import { definePart, runSections } from '../part';
import tasks from './runner/tasks';
import proc from './runner/proc';
import scripts from './runner/scripts';
import ui from './runner/ui';

export default definePart({
  name: 'runner',
  summary: 'Process runner: tasks, scripts, processes, output',
  run: (t) => runSections(t, [tasks, proc, ui, scripts]),
});
