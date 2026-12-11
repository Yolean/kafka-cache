FROM ghcr.io/yolean/node-kafka:ee7948919a3b07c001f8af6ec1b88b9958915781-root@sha256:bb34903ada87d753a51549cf604e7f7e46b2da0b1b86d97c30e1b81a7f6b0d56

RUN set -ex; \
  export DEBIAN_FRONTEND=noninteractive; \
  buildDeps=' \
    git \
    build-essential \
    python3 \
    libsasl2-dev \
    libssl-dev \
    zlib1g-dev \
    liblz4-dev \
  '; \
  apt-get update && apt-get install -y $buildDeps --no-install-recommends

WORKDIR /usr/local/lib/node_modules/kafka-cache

COPY package.json .

RUN  mkdir node_modules; \
  chown node node_modules; \
  su node -c "npm install"; \
  rm -rf /home/node/.npm; \
  rm -rf /home/node/.node-gyp

COPY . .

RUN ./node_modules/.bin/mocha -t 60000 --exit

FROM ghcr.io/yolean/node-kafka:ee7948919a3b07c001f8af6ec1b88b9958915781@sha256:f608c3b0be5d61a06c42bcca02e6788bee638b4a34d6c0d9600df091617b1cf4

COPY --from=0 /usr/local/lib/node_modules/kafka-cache /usr/local/lib/node_modules/kafka-cache

# Legacy
RUN ln -s /usr/local/lib/node_modules/kafka-cache /usr/src/yolean-kafka-cache \
  && ln -s /usr/local/lib/node_modules/kafka-cache /usr/src/kafka-cache
