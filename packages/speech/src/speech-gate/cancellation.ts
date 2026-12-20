import type { EffectScope } from "@chorus-bot/contracts";

export const ACTIVE_CANCELLATION_GRACE_MS = 250;

/**
 * 等待合作 Talker/finish 的有限取消宽限。定时器与销毁唤醒都归 session 域托管；
 * 父域停机清掉业务 timer 时，onDispose 会结束等待，避免 dispose 反被宽限卡死。
 */
export async function waitForDoneWithGrace(scope: EffectScope, done: Promise<void>): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false;
    let cancelTimer = (): void => undefined;
    let cancelDispose = (): void => undefined;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      cancelTimer();
      cancelDispose();
      resolve();
    };
    cancelTimer = scope.setTimeout(
      "active-cancellation-grace",
      finish,
      ACTIVE_CANCELLATION_GRACE_MS,
    );
    cancelDispose = scope.onDispose("active-cancellation-grace", finish);
    void done.then(finish);
  });
}
