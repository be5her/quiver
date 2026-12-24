/**
 * Runs a read once for everybody who asks for it at the same moment. A view that opens or refreshes asks for the same
 * thing from several places (the sidebar, the status bar, every open tab), and one answer does for all of them.
 *
 * The read starts `gatherMs` after the first question and takes in only the questions asked until then, so an answer is
 * never older than the question: whoever asks once it runs gets a read of their own.
 */
export class SharedReads {
  private readonly gathering = new Map<string, Promise<unknown>>();

  constructor(private readonly gatherMs = 5) {}

  /** `key` names the read with everything it depends on. The answer is shared, so nobody may change it. */
  read<T>(key: string, run: () => Promise<T>): Promise<T> {
    const asked = this.gathering.get(key);
    if (asked) return asked as Promise<T>;
    const answer = new Promise<void>((resolve) => setTimeout(resolve, this.gatherMs)).then(() => {
      this.gathering.delete(key);
      return run();
    });
    this.gathering.set(key, answer);
    return answer;
  }
}
