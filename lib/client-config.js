// Properties that kafka-cache sets itself, with the option that controls each
const RESERVED_PROPERTIES = {
  'group.id': 'groupIdPrefix',
  'metadata.broker.list': 'kafkaHost',
  'bootstrap.servers': 'kafkaHost'
};

// Matches librdkafka properties whose values are credentials or private keys,
// such as sasl.password, ssl.key.password, ssl.key.pem, sasl.oauthbearer.client.secret
// and sasl.oauthbearer.assertion.private.key.passphrase
const SENSITIVE_PROPERTY = /password|passphrase|secret|\.key\.pem$|^sasl\.oauthbearer\.config$/;

function validateKafkaConfig(kafkaConfig) {
  if (kafkaConfig === null || typeof kafkaConfig !== 'object' || Array.isArray(kafkaConfig)) {
    throw new Error('Option "kafkaConfig" must be an object of librdkafka properties');
  }
  Object.keys(kafkaConfig).forEach(property => {
    // node-rdkafka would pass these on as the strings "undefined" and "null"
    if (kafkaConfig[property] === undefined || kafkaConfig[property] === null) {
      throw new Error(`Option "kafkaConfig" has no value for "${property}"`);
    }
  });
  Object.keys(RESERVED_PROPERTIES).forEach(property => {
    if (Object.prototype.hasOwnProperty.call(kafkaConfig, property)) {
      throw new Error(`Option "kafkaConfig" can not set "${property}", use the option "${RESERVED_PROPERTIES[property]}"`);
    }
  });
}

function validateGroupIdPrefix(groupIdPrefix) {
  if (typeof groupIdPrefix !== 'string') {
    throw new Error('Option "groupIdPrefix" must be a string');
  }
}

// A copy of a librdkafka config that is safe to log
function redact(config) {
  if (!config || typeof config !== 'object') return config;
  return Object.keys(config).reduce((redacted, property) => {
    redacted[property] = SENSITIVE_PROPERTY.test(property) ? '[redacted]' : config[property];
    return redacted;
  }, {});
}

module.exports = {
  validateKafkaConfig,
  validateGroupIdPrefix,
  redact
};
