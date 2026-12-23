import { defineSections } from '../part';
import tasks from './runner/tasks';
import proc from './runner/proc';
import scripts from './runner/scripts';
import ui from './runner/ui';

export default defineSections({
  name: 'runner',
  summary: 'Process runner: tasks, scripts, processes, output',
  sections: { tasks, proc, ui, scripts },
});
