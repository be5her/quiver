import { defineSections } from '../part';
import memory from './queues/memory';
import kafka from './queues/kafka';
import sqs from './queues/sqs';
import rabbit from './queues/rabbit';
import ui from './queues/ui';

export default defineSections({
  name: 'queues',
  summary: 'Queues: Kafka, SQS and RabbitMQ',
  sections: { memory, kafka, sqs, rabbit, ui },
});
