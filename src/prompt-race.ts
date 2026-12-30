/**
 * Prompt arbitration between the pet and DSH's own desktop answerer.
 *
 * DSH's `approval/request` / `user-questions/request` waterfalls are serial: a listener that
 * awaits its own answer before calling `next()` hides the desktop card for the whole wait. This
 * module lets the bridge call `next()` immediately and race the two answers. The desktop card is
 * cancelled through the request's AbortSignal, so the signal handed downstream is swapped for a
 * bridge-owned one that mirrors the original and can also be aborted when the pet wins.
 */

export type AskMode = 'parallel' | 'serial';

export interface AskModeSetting {
  readonly mode: AskMode;
  /** False when the env value was not recognised (the caller may log a warning). */
  readonly recognized: boolean;
}

/**
 * Resolve `COOPANION_ASK_MODE`. Unknown values keep the default (`parallel`) so a typo never
 * silently disables the fix; the caller logs the warning once.
 */
export function resolveAskMode(raw: string | undefined): AskModeSetting {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '' || value === 'parallel' || value === 'on' || value === '1' || value === 'true') {
    return { mode: 'parallel', recognized: true };
  }
  if (value === 'serial' || value === 'off' || value === '0' || value === 'false') {
    return { mode: 'serial', recognized: true };
  }
  return { mode: 'parallel', recognized: false };
}

export interface SignalSwap {
  readonly signal: AbortSignal;
  /** Withdraw the downstream (desktop) answer without touching the original request signal. */
  abort(reason: Error): void;
  /** Put the original property back once the downstream chain has settled. */
  restore(): void;
}

/**
 * Replace `record.signal` with a derived signal so the bridge can cancel a forwarded desktop card
 * without aborting the tool call. Returns null when the property cannot be safely replaced.
 */
export function swapRequestSignal(
  record: { signal?: AbortSignal },
  original: AbortSignal | undefined,
): SignalSwap | null {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, 'signal');
    if (descriptor !== undefined) {
      const accessor = descriptor.get !== undefined || descriptor.set !== undefined;
      if (accessor
        ? descriptor.set === undefined || descriptor.configurable === false
        : descriptor.writable === false) {
        return null;
      }
    } else if (!Object.isExtensible(record)) {
      return null;
    }
    const controller = new AbortController();
    const forward = (): void => {
      controller.abort(original?.reason ?? new Error('prompt aborted'));
    };
    if (original !== undefined) {
      if (original.aborted) forward();
      else original.addEventListener('abort', forward, { once: true });
    }
    if (!Reflect.set(record, 'signal', controller.signal) || record.signal !== controller.signal) {
      original?.removeEventListener('abort', forward);
      return null;
    }
    return {
      signal: controller.signal,
      abort: (reason) => controller.abort(reason),
      restore: () => {
        original?.removeEventListener('abort', forward);
        try {
          if (descriptor === undefined) Reflect.deleteProperty(record, 'signal');
          else Object.defineProperty(record, 'signal', descriptor);
        } catch {
          // The gateway already captured the derived signal; restoring is hygiene only.
        }
      },
    };
  } catch {
    return null;
  }
}

export interface DesktopSettled {
  readonly kind: 'value' | 'error';
  readonly value?: unknown;
  readonly error?: unknown;
}

export interface DesktopAdapter<T> {
  /** Whether a resolved downstream value is an actual desktop answer. */
  isAnswer(value: unknown): boolean;
  /** Turn the pet's validated answer into the waterfall return value. */
  fromPet(value: T): unknown;
  /** Turn the settled downstream chain into the waterfall return value (or throw). */
  fromDesktop(settled: DesktopSettled): unknown;
}

export interface PetPrompt<T> {
  readonly result: Promise<T | undefined>;
  close(outcome: 'expired' | 'cancelled'): void;
}

/**
 * Race the pet's answer against the desktop chain. A valid desktop answer wins immediately; a
 * desktop "unavailable"/delegated result leaves the pet as the remaining answerer. If the pet
 * expires or disconnects, the desktop outcome is awaited and surfaced (the card is already shown).
 */
export function racePetWithDesktop<T>(
  pet: PetPrompt<T>,
  desktop: Promise<DesktopSettled>,
  adapter: DesktopAdapter<T>,
  onPetWins: () => void,
): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    let done = false;
    let desktopSettled: DesktopSettled | null = null;
    let petClosed = false;

    const finishDesktop = (): void => {
      if (done || desktopSettled === null) return;
      done = true;
      try {
        resolve(adapter.fromDesktop(desktopSettled));
      } catch (error) {
        reject(error);
      }
    };

    desktop.then((settled) => {
      desktopSettled = settled;
      if (settled.kind === 'value' && adapter.isAnswer(settled.value)) {
        if (done) return;
        done = true;
        try {
          pet.close('cancelled');
        } catch {
          // The desktop answer still stands even if withdrawing the pet prompt fails.
        }
        try {
          resolve(adapter.fromDesktop(settled));
        } catch (error) {
          reject(error);
        }
        return;
      }
      // Desktop has no answerer (unavailable / delegated / rejected). If the pet already gave up,
      // surface the desktop outcome; otherwise keep waiting for the pet.
      if (petClosed) finishDesktop();
    });

    const petClosedWithoutAnswer = (): void => {
      petClosed = true;
      if (desktopSettled !== null) finishDesktop();
    };

    pet.result.then(
      (value) => {
        if (value !== undefined) {
          if (done) return;
          done = true;
          try {
            onPetWins();
            resolve(adapter.fromPet(value));
          } catch (error) {
            reject(error);
          }
          return;
        }
        petClosedWithoutAnswer();
      },
      () => {
        // openAsk resolves `undefined` on every give-up path, so this should not happen. Treat a
        // rejected pet prompt like the pet closing without an answer: never leave it unhandled,
        // never leave the race pending when the desktop has already settled.
        petClosedWithoutAnswer();
      },
    );
  });
}
