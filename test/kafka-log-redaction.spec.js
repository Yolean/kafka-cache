const { expect } = require('chai');
const simple = require('simple-mock');
const Kafka = require('node-rdkafka');

const kafka = require('../lib/kafka');
const log = require('../lib/log');

const secrets = {
  'sasl.password': 'not-a-real-password',
  'sasl.oauthbearer.config': 'principal=not-a-real-principal',
  'ssl.key.pem': 'not-a-real-key'
};

const clientConfig = Object.assign({
  'metadata.broker.list': 'kafka:9095',
  'security.protocol': 'SASL_SSL',
  'sasl.mechanisms': 'SCRAM-SHA-512',
  'sasl.username': 'ns.app'
}, secrets);

// A client that is never connected, so that nothing reaches a broker
class FakeClient {
  constructor(config) {
    this.config = config;
  }
  on() { return this; }
  connect() {}
  setPollInterval() {}
}

describe('kafka client logs', function () {

  let logCalls;
  const { KafkaConsumer, Producer } = Kafka;

  beforeEach(function () {
    logCalls = [];
    ['debug', 'info', 'warn', 'error'].forEach(level => {
      simple.mock(log, level).callFn((...args) => logCalls.push({ level, args }));
    });
    // simple-mock would call the class without new
    Kafka.KafkaConsumer = FakeClient;
    Kafka.Producer = FakeClient;
    // Each client registers a listener to disconnect at exit
    simple.mock(process, 'on').returnWith(process);
  });

  afterEach(function () {
    simple.restore();
    Kafka.KafkaConsumer = KafkaConsumer;
    Kafka.Producer = Producer;
  });

  function logCall(level, message) {
    const call = logCalls.find(({ level: l, args }) => l === level && args.includes(message));
    expect(call, `log.${level} '${message}'`).to.exist;
    return call.args[0];
  }

  function expectNoSecretLogged() {
    const logged = JSON.stringify(logCalls);
    Object.keys(secrets).forEach(property => expect(logged).not.to.include(secrets[property]));
  }

  it('redacts credentials in the stream consumer\'s config at debug and info', function () {
    kafka.stream('ns.app.001', 'ns.app.node-kafka-cache_pod-1', clientConfig, 0, () => {});

    const setup = logCall('debug', 'Setting up kafka stream');
    const creating = logCall('info', 'Creating consumer...');
    Object.keys(secrets).forEach(property => {
      expect(setup.options[property]).to.equal('[redacted]');
      expect(creating.consumerOptions[property]).to.equal('[redacted]');
    });
    expect(creating.consumerOptions['sasl.username']).to.equal('ns.app');
    expectNoSecretLogged();
  });

  it('logs no credentials when creating the offset consumers and the producer', function () {
    kafka.checkTopicExists('ns.app.001', clientConfig, () => {});
    kafka.queryTopicOffsetFromTimestamp('ns.app.001', clientConfig, Date.now(), () => {});
    kafka.createProducer(clientConfig);

    expect(logCalls).not.to.be.empty;
    expectNoSecretLogged();
  });
});
