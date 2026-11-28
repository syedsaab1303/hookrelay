import { deliveryMessageSchema, TOPICS, type Kafka, type Logger } from '@hookrelay/core';

/**
 * TEMPORARY (M1 only): joins the worker consumer group on `deliveries.v1` and logs each message.
 * M2 replaces it with the real delivery consumer (load from DB, claim lease, sign, POST).
 *
 * Already uses the pattern M2 needs: auto-commit is OFF and the offset is committed manually after
 * the message was handled. Committed offset = "the group has finished everything before this".
 */
export async function startLoggingConsumer(deps: {
  kafka: Kafka;
  logger: Logger;
  groupId: string;
}): Promise<{ stop(): Promise<void> }> {
  const logger = deps.logger.child({ loop: 'logging-consumer' });
  const consumer = deps.kafka.consumer({
    kafkaJS: { groupId: deps.groupId, fromBeginning: true, autoCommit: false },
  });
  await consumer.connect();
  await consumer.subscribe({ topics: [TOPICS.deliveries] });

  await consumer.run({
    eachMessage: async ({ topic, partition, message }) => {
      const parsed = safeParse(message.value?.toString('utf8'));
      if (parsed) {
        logger.info(
          {
            delivery_id: parsed.delivery_id,
            reason: parsed.reason,
            partition,
            offset: message.offset,
          },
          'delivery message received (M1 logs only; real delivery arrives in M2)',
        );
      } else {
        logger.warn({ partition, offset: message.offset }, 'invalid delivery message (DLQ in M2)');
      }
      // Commit offset + 1: the next message this group should read on this partition.
      await consumer.commitOffsets([
        { topic, partition, offset: (BigInt(message.offset) + 1n).toString() },
      ]);
    },
  });

  return { stop: () => consumer.disconnect() };
}

function safeParse(raw: string | undefined) {
  if (raw === undefined) return null;
  try {
    const result = deliveryMessageSchema.safeParse(JSON.parse(raw));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
