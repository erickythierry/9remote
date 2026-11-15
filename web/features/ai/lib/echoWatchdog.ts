// Settle-once watchdog for an acked prompt whose user_message never came back:
// silence past the budget surfaces the prompt as resendable instead of blank.
export function createEchoWatchdog({
  timeoutMs,
  schedule = (fn, ms) => setTimeout(fn, ms),
  clear = (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  onMissing
}: {
  timeoutMs: number;
  schedule?: (fn: () => void, ms: number) => unknown;
  clear?: (id: unknown) => void;
  onMissing?: () => void;
}) {
  let timer: unknown = null;
  let done = false;
  return {
    arm() {
      if (done || timer != null) return;
      timer = schedule(() => {
        timer = null;
        if (done) return;
        done = true;
        onMissing?.();
      }, timeoutMs);
    },
    settle() {
      if (done) return;
      done = true;
      if (timer != null) { clear(timer); timer = null; }
    }
  };
}
