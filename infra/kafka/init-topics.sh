#!/usr/bin/env bash
# Creates HookRelay's Kafka topics. Idempotent: safe to run on every `docker compose up`.
#
#   deliveries.v1      6 partitions. Message key = endpoint_id, so one endpoint's messages share a partition.
#                      Up to 6 worker processes in one consumer group can consume in parallel.
#   deliveries.dlq.v1  1 partition. Dead deliveries, for inspection. PostgreSQL stays the source of truth.
set -euo pipefail

BOOTSTRAP_SERVER="${BOOTSTRAP_SERVER:-kafka:9092}"
TOPICS_CMD=/opt/kafka/bin/kafka-topics.sh

create_topic() {
  local topic="$1" partitions="$2"
  "$TOPICS_CMD" --bootstrap-server "$BOOTSTRAP_SERVER" --create --if-not-exists \
    --topic "$topic" --partitions "$partitions" --replication-factor 1
}

create_topic deliveries.v1 6
create_topic deliveries.dlq.v1 1

echo "Topics ready:"
"$TOPICS_CMD" --bootstrap-server "$BOOTSTRAP_SERVER" --describe --topic 'deliveries\..*'
