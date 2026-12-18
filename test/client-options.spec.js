const { expect } = require('chai');
const simple = require('simple-mock');

const kafka = require('../lib/kafka');
const KafkaCache = require('../lib');
const { redact } = require('../lib/client-config');

const log = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {}
};

const securityConfig = {
  'security.protocol': 'SASL_SSL',
  'sasl.mechanisms': 'SCRAM-SHA-512',
  'sasl.username': 'ns.app',
  'sasl.password': 'not-a-real-password',
  'ssl.ca.pem': '-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n',
  'client.rack': 'zone-a'
};

describe('kafka client options', function () {

  let checkTopicExists, queryTopicOffsetFromTimestamp, stream, createProducer;
  const suffix = process.env.KAFKA_CACHE_GROUP_SUFFIX;

  beforeEach(function () {
    process.env.KAFKA_CACHE_GROUP_SUFFIX = 'pod-1';
    checkTopicExists = simple.mock(kafka, 'checkTopicExists').callFn((topic, options, callback) => callback(null, -1));
    queryTopicOffsetFromTimestamp = simple.mock(kafka, 'queryTopicOffsetFromTimestamp').callFn((topic, options, timestamp, callback) => callback(null, 0));
    stream = simple.mock(kafka, 'stream').returnWith({ endStream: () => {} });
    createProducer = simple.mock(kafka, 'createProducer').resolveWith({});
  });

  afterEach(function () {
    simple.restore();
    if (suffix === undefined) delete process.env.KAFKA_CACHE_GROUP_SUFFIX;
    else process.env.KAFKA_CACHE_GROUP_SUFFIX = suffix;
  });

  async function createReadyCache(options) {
    const cache = KafkaCache.create(Object.assign({
      kafkaHost: 'kafka:9092',
      topic: 'ns.app.001',
      log
    }, options));
    await cache.onReady();
    return cache;
  }

  it('keeps the group ids and client configs without the new options', async function () {
    await createReadyCache({ readOnly: false, consumeFromTimestamp: 1700000000000 });

    const consumerConfig = { 'metadata.broker.list': 'kafka:9092', 'fetch.wait.max.ms': 50 };
    expect(checkTopicExists.lastCall.args[1]).to.deep.equal(Object.assign({ 'group.id': 'check-topic-exists' }, consumerConfig));
    expect(queryTopicOffsetFromTimestamp.lastCall.args[1]).to.deep.equal(Object.assign({ 'group.id': 'query-topic-offset-from-timestamp' }, consumerConfig));
    expect(stream.lastCall.args.slice(0, 3)).to.deep.equal(['ns.app.001', 'node-kafka-cache_pod-1', consumerConfig]);
    expect(createProducer.lastCall.arg).to.deep.equal({
      'metadata.broker.list': 'kafka:9092',
      'compression.codec': 'snappy',
      'message.max.bytes': 1048576
    });
  });

  it('prefixes every group id with groupIdPrefix', async function () {
    await createReadyCache({ groupIdPrefix: 'ns.app.', consumeFromTimestamp: 1700000000000 });

    expect(checkTopicExists.lastCall.args[1]['group.id']).to.equal('ns.app.check-topic-exists');
    expect(queryTopicOffsetFromTimestamp.lastCall.args[1]['group.id']).to.equal('ns.app.query-topic-offset-from-timestamp');
    expect(stream.lastCall.args[1]).to.equal('ns.app.node-kafka-cache_pod-1');
  });

  it('passes kafkaConfig to every consumer and to the producer', async function () {
    await createReadyCache({ kafkaConfig: securityConfig, readOnly: false, consumeFromTimestamp: 1700000000000 });

    [
      checkTopicExists.lastCall.args[1],
      queryTopicOffsetFromTimestamp.lastCall.args[1],
      stream.lastCall.args[2],
      createProducer.lastCall.arg
    ].forEach(config => {
      expect(config).to.include(securityConfig);
      expect(config['metadata.broker.list']).to.equal('kafka:9092');
    });
    expect(stream.lastCall.args[2]).not.to.have.property('group.id');
  });

  it('passes kafkaConfig to the producer of createKafkaWrite', async function () {
    const write = KafkaCache.createKafkaWrite({ kafkaHost: 'kafka:9092', topic: 'ns.app.001', kafkaConfig: securityConfig, log });
    simple.mock(kafka, 'write').callFn((producerReady, topic, value, key, callback) => callback(null, 0));
    await write('key', { value: 1 });

    expect(createProducer.lastCall.arg).to.include(securityConfig);
  });

  it('lets kafkaConfig override kafka-cache\'s other client properties', async function () {
    await createReadyCache({ kafkaConfig: { 'fetch.wait.max.ms': 100 } });

    expect(stream.lastCall.args[2]['fetch.wait.max.ms']).to.equal(100);
  });

  it('lets kafkaConfig override the producer properties of writeCompression and writeMaxBytesUncompressed', async function () {
    const write = KafkaCache.createKafkaWrite({
      kafkaHost: 'kafka:9092',
      topic: 'ns.app.001',
      kafkaConfig: { 'compression.codec': 'gzip', 'message.max.bytes': 2097152 },
      log
    });
    simple.mock(kafka, 'write').callFn((producerReady, topic, value, key, callback) => callback(null, 0));
    await write('key', { value: 1 });

    expect(createProducer.lastCall.arg).to.deep.equal({
      'metadata.broker.list': 'kafka:9092',
      'compression.codec': 'gzip',
      'message.max.bytes': 2097152
    });
  });

  ['group.id', 'metadata.broker.list', 'bootstrap.servers'].forEach(property => {
    it(`rejects ${property} in kafkaConfig`, function () {
      const kafkaConfig = { [property]: 'x' };
      expect(() => KafkaCache.create({ topic: 'ns.app.001', kafkaConfig, log })).to.throw(property);
      expect(() => KafkaCache.createKafkaWrite({ topic: 'ns.app.001', kafkaConfig, log })).to.throw(property);
    });
  });

  it('uses the defaults for options given as undefined', async function () {
    await createReadyCache({ kafkaConfig: undefined, groupIdPrefix: undefined });

    expect(stream.lastCall.args[1]).to.equal('node-kafka-cache_pod-1');
    expect(stream.lastCall.args[2]).to.deep.equal({ 'metadata.broker.list': 'kafka:9092', 'fetch.wait.max.ms': 50 });
  });

  it('uses the defaults for options given as undefined to createKafkaWrite', async function () {
    const write = KafkaCache.createKafkaWrite({ kafkaHost: 'kafka:9092', topic: 'ns.app.001', kafkaConfig: undefined, log });
    simple.mock(kafka, 'write').callFn((producerReady, topic, value, key, callback) => callback(null, 0));
    await write('key', { value: 1 });

    expect(createProducer.lastCall.arg).to.deep.equal({
      'metadata.broker.list': 'kafka:9092',
      'compression.codec': 'snappy',
      'message.max.bytes': 1048576
    });
  });

  it('rejects a kafkaConfig property without a value, such as from an unset env', function () {
    expect(() => KafkaCache.create({ topic: 'ns.app.001', kafkaConfig: { 'sasl.username': undefined }, log })).to.throw('sasl.username');
    expect(() => KafkaCache.createKafkaWrite({ topic: 'ns.app.001', kafkaConfig: { 'ssl.ca.pem': null }, log })).to.throw('ssl.ca.pem');
  });

  [
    ['a string', 'security.protocol=SASL_SSL'],
    ['null', null],
    ['an array', [['security.protocol', 'SASL_SSL']]]
  ].forEach(([description, kafkaConfig]) => {
    it(`rejects a kafkaConfig that is ${description}`, function () {
      expect(() => KafkaCache.create({ topic: 'ns.app.001', kafkaConfig, log })).to.throw('must be an object');
      expect(() => KafkaCache.createKafkaWrite({ topic: 'ns.app.001', kafkaConfig, log })).to.throw('must be an object');
    });
  });

  it('rejects a groupIdPrefix that is not a string', function () {
    expect(() => KafkaCache.create({ topic: 'ns.app.001', groupIdPrefix: null, log })).to.throw('groupIdPrefix');
  });

  it('redacts credentials from client configs before they are logged', function () {
    const redacted = redact(Object.assign({
      'ssl.key.pem': 'key',
      'ssl.key.password': 'pw',
      'sasl.oauthbearer.client.secret': 's',
      'sasl.oauthbearer.assertion.private.key.passphrase': 'p',
      'sasl.oauthbearer.config': 'principal=admin'
    }, securityConfig));

    expect(redacted['sasl.password']).to.equal('[redacted]');
    expect(redacted['ssl.key.pem']).to.equal('[redacted]');
    expect(redacted['ssl.key.password']).to.equal('[redacted]');
    expect(redacted['sasl.oauthbearer.client.secret']).to.equal('[redacted]');
    expect(redacted['sasl.oauthbearer.assertion.private.key.passphrase']).to.equal('[redacted]');
    expect(redacted['sasl.oauthbearer.config']).to.equal('[redacted]');
    expect(redacted['sasl.username']).to.equal('ns.app');
    expect(redacted['ssl.ca.pem']).to.equal(securityConfig['ssl.ca.pem']);
    expect(securityConfig['sasl.password']).to.equal('not-a-real-password');
  });
});
