const { expect } = require('chai');
const Kafka = require('node-rdkafka');
const KafkaCache = require('.');

// A broker that authenticates every client with SCRAM and authorizes it with ACLs:
// the user may read and write KAFKA_SASL_TOPIC and use consumer groups prefixed "<username>."
const {
  KAFKA_SASL_BOOTSTRAP,
  KAFKA_SASL_USERNAME,
  KAFKA_SASL_PASSWORD,
  KAFKA_SASL_TOPIC,
  KAFKA_CACHE_GROUP_SUFFIX
} = process.env;

const kafkaConfig = {
  'security.protocol': 'SASL_PLAINTEXT',
  'sasl.mechanisms': 'SCRAM-SHA-512',
  'sasl.username': KAFKA_SASL_USERNAME,
  'sasl.password': KAFKA_SASL_PASSWORD,
  'client.rack': 'zone-a'
};

const groupIdPrefix = KAFKA_SASL_USERNAME + '.';

// Resolves the group's committed offset, -1001 (invalid) if it has none.
// A refused group times out, and librdkafka logs the refusal only with debug=cgrp:
// the error gets those log messages as groupLog.
function committedOffset(groupId) {
  const groupLog = [];
  return new Promise((resolve, reject) => {
    const consumer = new Kafka.KafkaConsumer(Object.assign({
      'metadata.broker.list': KAFKA_SASL_BOOTSTRAP,
      'group.id': groupId,
      'enable.auto.commit': false,
      'debug': 'cgrp',
      'event_cb': true
    }, kafkaConfig), {});
    consumer.on('event.log', ({ message }) => groupLog.push(message));
    consumer.connect({}, err => {
      if (err) reject(err);
    });
    consumer.on('ready', () => {
      consumer.committed([{ topic: KAFKA_SASL_TOPIC, partition: 0 }], 5000, (err, toppars) => {
        consumer.disconnect();
        if (err) reject(Object.assign(err, { groupLog }));
        else resolve(toppars[0].offset);
      });
    });
  });
}

describe('a broker that requires SASL and ACLs', function () {
  this.timeout(60000);

  before(function () {
    if (!KAFKA_SASL_BOOTSTRAP) this.skip();
  });

  it('reads and writes with kafkaConfig, and commits in a group under groupIdPrefix', async function () {
    const cache = KafkaCache.create({
      kafkaHost: KAFKA_SASL_BOOTSTRAP,
      topic: KAFKA_SASL_TOPIC,
      readOnly: false,
      kafkaConfig,
      groupIdPrefix,
      consumeFromTimestamp: Date.now() - 3600000
    });
    await cache.onReady();

    const key = 'sasl-' + Date.now();
    const offset = await cache.put(key, { written: 'over SASL' });
    await cache.waitForOffset(offset);
    expect(await cache.get(key)).to.deep.equal({ written: 'over SASL' });

    // The stream's consumer commits automatically, every 5 seconds by default
    const groupId = groupIdPrefix + 'node-kafka-cache_' + KAFKA_CACHE_GROUP_SUFFIX;
    let committed;
    for (let attempt = 0; attempt < 20 && !(committed > offset); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      committed = await committedOffset(groupId);
    }
    expect(committed).to.equal(offset + 1);
  });

  it('is refused a group outside the prefix, as the commits of an unprefixed group would be', async function () {
    let err = null;
    try {
      await committedOffset('node-kafka-cache_' + KAFKA_CACHE_GROUP_SUFFIX);
    } catch (_err) {
      err = _err;
    }
    expect(err).to.have.property('code', Kafka.CODES.ERRORS.ERR__TIMED_OUT);
    expect(err.groupLog.join('\n')).to.include('Group authorization failed');
  });
});
