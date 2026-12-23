import { defineSections } from '../part';
import tasks from './runner/tasks';
import proc from './runner/proc';
import ui from './runner/ui';

export default defineSections({
  name: 'runner',
  summary: 'Process runner: tasks, processes, output',
  sections: { tasks, proc, ui },
});
