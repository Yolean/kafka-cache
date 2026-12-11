const kafka = require('./kafka');
const KafkaCache = require('./KafkaCache');
const { getCustomEncoding } = require('./custom-encodings');
const { validateKafkaConfig, validateGroupIdPrefix } = require('./client-config');
const moment = require('moment');
const { promisify } = require('util');

const envMaxB = 'KAFKA_CACHE_DEFAULT_WRITE_MAX_BYTES_UNCOMPRESSED';

const defaults = {
  kafkaHost: 'http://localhost:9092', // We never talked about this one but I guess it's required nonetheless
  // topic: 'build-contract.basics.001',
  resolver: x => x,
  valueEncoding: 'json',
  keyEncoding: 'utf-8',
  writeCompression: 'snappy', // snappy,gzip etc?
  writeMaxBytesUncompressed: process.env[envMaxB] && parseInt(process.env[envMaxB]) || 1048576, // http://kafka.apache.org/documentation/#producerconfigs_max.request.size
  compressValues: false,
  consumeFromOffset: 'beginning',
  log: require('./log'),
  readOnly: true, // defaulting to false would mean we might open a lot of unnecessary producers
  consumeFromTimestamp: null, // set to an EPOCH timestamp to have us query for offset on that timestamp through node-rdkafka
  kafkaConfig: {}, // librdkafka properties for every consumer and producer, applied over kafka-cache's own
  groupIdPrefix: '' // prepended to every consumer group id
  // onUpdate TODO
  // logger TODO
}

// A too low consumer wait time means that we'll start receiving a bunch of empty messages
// where librdkafka will enter some kind of chill-down period and actually wait longer than
// this between the polls
const CONSUMER_MAX_WAIT = 50;

function validateOptions(options) {
  validateKafkaConfig(options.kafkaConfig);
  validateGroupIdPrefix(options.groupIdPrefix);
  if (options.consumeFromTimestamp) {
    const mTimestamp = moment(options.consumeFromTimestamp);
    if (!mTimestamp.isValid()) throw new Error('Received invalid option "consumeFromTimestamp": ' + options.consumeFromTimestamp);
  }
}

// The client options get their defaults also when given as undefined, such as from an unset env
function withDefaults(...optionObjects) {
  const options = Object.assign({}, ...optionObjects);
  ['kafkaConfig', 'groupIdPrefix'].forEach(key => {
    if (options[key] === undefined) options[key] = defaults[key];
  });
  return options;
}

function create(options) {

  options = withDefaults(defaults, options);

  validateOptions(options);

  const metrics = createMetricsApi(options);

  const streamReady = createKafkaStream(options);

  const customValueEncoding = getCustomEncoding(options.valueEncoding);

  return new KafkaCache({
    streamReady,
    kafkaWrite: createKafkaWrite(streamReady, options, customValueEncoding),
    resolver: options.resolver,
    levelupOptions: {
      valueEncoding: customValueEncoding || options.valueEncoding,
      keyEncoding: options.keyEncoding,
      leveldown: options.leveldown
    },
    compressValues: options.compressValues,
    log: options.log,
    metrics
  });
}

function createMetricsApi({ metrics, log }) {

  if (metrics) {
    const missingKeyCounter = new metrics.Counter({
      name: 'kafka_cache_missing_kafka_key',
      help: 'A message was ignored due to lack of kafka "key" attribute'
    });
    const streamErrorCounter = new metrics.Counter({
      name: 'kafka_cache_stream_error',
      help: 'A kafka error was encountered, likely causing connect failure'
    });
    const consumerLagGauge = new metrics.Gauge({
      name: 'kafka_cache_consumer_lag',
      help: 'The consumer_lag statistics metric as reported by librdkafka (should only momentarily be > 0)',
      labelNames: ['topic', 'partition']
    });

    log.info('Prometheus metrics enabled!');

    return {
      incMissingKey: () => missingKeyCounter.inc(),
      incStreamError: () => streamErrorCounter.inc(),
      onKafkaStats: (payload) => {
        const stats = JSON.parse(payload.message.toString());

        Object.keys(stats.topics).forEach(topicName => {
          const partitions = stats.topics[topicName].partitions;

          Object.keys(partitions).forEach(partitionNumber => {
            // I'm not quite sure what this topic is reported for.
            // I'm guessing it's got something to do with the bootstrap broker
            // that also gets reported maybe?
            if (partitionNumber === '-1') return;

            const { consumer_lag } = partitions[partitionNumber];

            consumerLagGauge.set({
              topic: topicName,
              partition: partitionNumber
            }, consumer_lag);
          });
        });
      }
    };
  } else {
    log.warn('Missing "metrics" option, prometheus metrics is disabled!');

    return {
      incMissingKey: () => {},
      incStreamError: () => {},
      onKafkaStats: () => {}
    }
  }
}

function getGroupId(groupIdPrefix) {
  const suffix = process.env.KAFKA_CACHE_GROUP_SUFFIX;
  if (!suffix) throw new Error('Missing env KAFKA_CACHE_GROUP_SUFFIX');

  return groupIdPrefix + 'node-kafka-cache_' + suffix;
}

function createKafkaStream({ topic, kafkaHost, kafkaConfig, groupIdPrefix, consumeFromTimestamp, consumeFromOffset, log }) {

  const consumerOptions = Object.assign({
    'metadata.broker.list': kafkaHost,
    'fetch.wait.max.ms': CONSUMER_MAX_WAIT
  }, kafkaConfig);

  // The short-lived consumers that only query offsets get group ids too, as librdkafka requires one
  const withGroupId = name => Object.assign({ 'group.id': groupIdPrefix + name }, consumerOptions);

  return new Promise((resolve, reject) => {

    kafka.checkTopicExists(topic, withGroupId('check-topic-exists'), async (err, readyOffset) => {
      if (err) return reject(err);

      if (consumeFromTimestamp) {
        consumeFromOffset = await promisify(kafka.queryTopicOffsetFromTimestamp)(topic, withGroupId('query-topic-offset-from-timestamp'), consumeFromTimestamp);
        if (consumeFromOffset === -1) consumeFromOffset = Math.max(readyOffset, 0);
      }

      log.info({ topic, kafkaHost, consumeFromOffset, consumeFromTimestamp }, 'Setting up kafka stream starting from offset');

      const groupId = getGroupId(groupIdPrefix);

      resolve({
        stream: kafka.stream.bind(null, topic, groupId, consumerOptions, consumeFromOffset),
        currentTopicOffset: readyOffset
      });
    });
  });
}

function createKafkaWrite(streamReady, { log, topic, kafkaHost, kafkaConfig, writeCompression, writeMaxBytesUncompressed, readOnly }, customValueEncoding) {
  log.debug({ readOnly, hasCustomValueEncoding: !!customValueEncoding }, 'Setting up kafka write producer');

  if (readOnly) return () => { throw new Error('KafkaCache.put is disabled for readOnly caches, please create the cache with readOnly=false!'); }

  // Wait for/make sure the stream gets ready before we create our producer.
  // Both validates topic existence, connection is ok and that we don't
  // write without reading.
  const producerReady = streamReady.then(() => {
    return kafka.createProducer(Object.assign({
     'metadata.broker.list': kafkaHost,
     'compression.codec': writeCompression,
     // https://github.com/edenhill/librdkafka/issues/3246#issuecomment-774001962
     'message.max.bytes': writeMaxBytesUncompressed,
     // TODO I don't know how we should set this for a more generic case
     // 'queue.buffering.max.ms': PRODUCER_MAX_WAIT
   }, kafkaConfig));
  });

  producerReady.then(() => log.info({ topic, kafkaHost }, 'Producer ready'));

  return (key, value, callback) => {
    log.debug({ key, hasCustomValueEncoding: !!customValueEncoding }, 'Put received, writing to kafka');

    if (customValueEncoding) value = customValueEncoding.encode(value);

    return new Promise((resolve, reject) => {
      kafka.write(producerReady, topic, value, key, (err, offset) => {
        if (err) {
          log.error(err);

          reject(err);
          if (callback) callback(err);
          return;
        }

        resolve(offset);
        if (callback) callback(null, offset);
      });
    });
  };
}

module.exports = {
  create,
  createKafkaWrite: options => {
    options = withDefaults(defaults, { readOnly: false }, options);
    validateKafkaConfig(options.kafkaConfig);
    return createKafkaWrite(Promise.resolve(), options, getCustomEncoding(options.valueEncoding));
  }
};