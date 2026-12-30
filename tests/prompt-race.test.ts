import { describe, expect, it, vi } from 'vitest';
import {
  racePetWithDesktop,
  resolveAskMode,
  swapRequestSignal,
  type DesktopAdapter,
  type DesktopSettled,
  type PetPrompt,
} from '../src/prompt-race.ts';

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakePet<T>(): {
  pet: PetPrompt<T>;
  resolve: (value: T | undefined) => void;
  reject: (reason?: unknown) => void;
  outcomes: string[];
} {
  const settled = deferred<T | undefined>();
  const outcomes: string[] = [];
  return {
    pet: {
      result: settled.promise,
      close: (outcome) => {
        outcomes.push(outcome);
        settled.resolve(undefined);
      },
    },
    resolve: settled.resolve,
    reject: settled.reject,
    outcomes,
  };
}

const stringAdapter: DesktopAdapter<string> = {
  isAnswer: (value) => value === 'desktop-ok',
  fromPet: (value) => `pet:${value}`,
  fromDesktop: (settled) => {
    if (settled.kind === 'error') throw settled.error;
    return settled.value === 'desktop-ok' ? 'desktop-ok' : 'unavailable';
  },
};

describe('resolveAskMode', () => {
  it('defaults to parallel and accepts the documented aliases', () => {
    for (const raw of [undefined, '', '  ', 'parallel', 'PARALLEL', 'on', '1', 'true']) {
      expect(resolveAskMode(raw)).toEqual({ mode: 'parallel', recognized: true });
    }
    for (const raw of ['serial', 'Serial', 'off', '0', 'false']) {
      expect(resolveAskMode(raw)).toEqual({ mode: 'serial', recognized: true });
    }
  });

  it('keeps parallel for unknown values and reports them as unrecognised', () => {
    expect(resolveAskMode('typo')).toEqual({ mode: 'parallel', recognized: false });
  });
});

describe('swapRequestSignal', () => {
  it('hands a derived signal downstream, mirrors the original abort, and restores the original', () => {
    const original = new AbortController();
    const record: { signal?: AbortSignal } = { signal: original.signal };
    const swap = swapRequestSignal(record, original.signal);
    expect(swap).not.toBeNull();
    expect(record.signal).toBe(swap!.signal);
    expect(record.signal).not.toBe(original.signal);

    // Aborting the derived signal withdraws the desktop prompt without aborting the tool.
    const reason = new Error('pet answered');
    swap!.abort(reason);
    expect(swap!.signal.aborted).toBe(true);
    expect(swap!.signal.reason).toBe(reason);
    expect(original.signal.aborted).toBe(false);

    swap!.restore();
    expect(record.signal).toBe(original.signal);
  });

  it('forwards an abort of the original signal to the derived one', () => {
    const original = new AbortController();
    const record: { signal?: AbortSignal } = { signal: original.signal };
    const swap = swapRequestSignal(record, original.signal)!;
    const reason = new Error('tool cancelled');
    original.abort(reason);
    expect(swap.signal.aborted).toBe(true);
    expect(swap.signal.reason).toBe(reason);
    swap.restore();
  });

  it('aborts the derived signal immediately when the original is already aborted', () => {
    const original = new AbortController();
    original.abort(new Error('already cancelled'));
    const record: { signal?: AbortSignal } = { signal: original.signal };
    const swap = swapRequestSignal(record, original.signal)!;
    expect(swap.signal.aborted).toBe(true);
    swap.restore();
  });

  it('adds a signal to a plain object without one and removes it on restore', () => {
    const record: { signal?: AbortSignal } = {};
    const swap = swapRequestSignal(record, undefined)!;
    expect(record.signal).toBe(swap.signal);
    swap.restore();
    expect(Object.hasOwn(record, 'signal')).toBe(false);
  });

  it('refuses frozen, non-writable, getter-only and non-extensible records', () => {
    const signal = new AbortController().signal;
    expect(swapRequestSignal(Object.freeze({ signal }), signal)).toBeNull();

    const nonWritable: { signal?: AbortSignal } = {};
    Object.defineProperty(nonWritable, 'signal', { value: signal, writable: false, configurable: true, enumerable: true });
    expect(swapRequestSignal(nonWritable, signal)).toBeNull();

    const getterOnly: { signal?: AbortSignal } = {};
    Object.defineProperty(getterOnly, 'signal', { get: () => signal, configurable: true });
    expect(swapRequestSignal(getterOnly, signal)).toBeNull();

    expect(swapRequestSignal(Object.preventExtensions({}), undefined)).toBeNull();
  });
});

describe('racePetWithDesktop', () => {
  it('returns a valid desktop answer first and withdraws the pet request', async () => {
    const pet = fakePet<string>();
    const desktop = deferred<DesktopSettled>();
    const onPetWins = vi.fn();
    const result = racePetWithDesktop(pet.pet, desktop.promise, stringAdapter, onPetWins);
    desktop.resolve({ kind: 'value', value: 'desktop-ok' });
    await expect(result).resolves.toBe('desktop-ok');
    expect(pet.outcomes).toEqual(['cancelled']);
    expect(onPetWins).not.toHaveBeenCalled();
  });

  it('returns the pet answer first and ignores a late desktop answer', async () => {
    const pet = fakePet<string>();
    const desktop = deferred<DesktopSettled>();
    const onPetWins = vi.fn();
    const result = racePetWithDesktop(pet.pet, desktop.promise, stringAdapter, onPetWins);
    pet.resolve('pet-ok');
    await expect(result).resolves.toBe('pet:pet-ok');
    expect(onPetWins).toHaveBeenCalledTimes(1);
    desktop.resolve({ kind: 'value', value: 'desktop-ok' });
    await Promise.resolve();
    await expect(result).resolves.toBe('pet:pet-ok');
  });

  it('keeps waiting for the pet when the desktop has no answerer', async () => {
    const pet = fakePet<string>();
    const desktop = deferred<DesktopSettled>();
    const result = racePetWithDesktop(pet.pet, desktop.promise, stringAdapter, () => {});
    desktop.resolve({ kind: 'value', value: 'unavailable' });
    await Promise.resolve();
    pet.resolve('pet-ok');
    await expect(result).resolves.toBe('pet:pet-ok');
  });

  it('waits for the desktop when the pet closes without an answer', async () => {
    const pet = fakePet<string>();
    const desktop = deferred<DesktopSettled>();
    const result = racePetWithDesktop(pet.pet, desktop.promise, stringAdapter, () => {});
    pet.resolve(undefined);
    await Promise.resolve();
    desktop.resolve({ kind: 'value', value: 'desktop-ok' });
    await expect(result).resolves.toBe('desktop-ok');
  });

  it('surfaces the desktop fallback when neither side can answer', async () => {
    const pet = fakePet<string>();
    const desktop = deferred<DesktopSettled>();
    const result = racePetWithDesktop(pet.pet, desktop.promise, stringAdapter, () => {});
    desktop.resolve({ kind: 'value', value: 'unavailable' });
    pet.resolve(undefined);
    await expect(result).resolves.toBe('unavailable');
  });

  it('propagates a desktop failure once the pet has closed', async () => {
    const pet = fakePet<string>();
    const desktop = deferred<DesktopSettled>();
    const boom = new Error('no provider');
    const result = racePetWithDesktop(pet.pet, desktop.promise, stringAdapter, () => {});
    const expectation = expect(result).rejects.toBe(boom);
    desktop.resolve({ kind: 'error', error: boom });
    pet.resolve(undefined);
    await expectation;
  });

  it('treats a rejected pet prompt as a closed pet and lets the desktop answer', async () => {
    const pet = fakePet<string>();
    const desktop = deferred<DesktopSettled>();
    const result = racePetWithDesktop(pet.pet, desktop.promise, stringAdapter, () => {});
    pet.reject(new Error('pet prompt failed'));
    await Promise.resolve();
    desktop.resolve({ kind: 'value', value: 'desktop-ok' });
    await expect(result).resolves.toBe('desktop-ok');
  });

  it('surfaces the desktop fallback when the pet prompt rejects and the desktop has no answerer', async () => {
    const pet = fakePet<string>();
    const desktop = deferred<DesktopSettled>();
    const result = racePetWithDesktop(pet.pet, desktop.promise, stringAdapter, () => {});
    desktop.resolve({ kind: 'value', value: 'unavailable' });
    pet.reject(new Error('pet prompt failed'));
    await expect(result).resolves.toBe('unavailable');
  });

  it('still resolves the desktop answer when withdrawing the pet prompt throws', async () => {
    const desktop = deferred<DesktopSettled>();
    const brokenPet: PetPrompt<string> = {
      result: new Promise<string | undefined>(() => {}),
      close: () => { throw new Error('close failed'); },
    };
    const result = racePetWithDesktop(brokenPet, desktop.promise, stringAdapter, () => {});
    desktop.resolve({ kind: 'value', value: 'desktop-ok' });
    await expect(result).resolves.toBe('desktop-ok');
  });

  it('rejects when the adapter cannot map the pet answer', async () => {
    const pet = fakePet<string>();
    const desktop = deferred<DesktopSettled>();
    const broken: DesktopAdapter<string> = {
      ...stringAdapter,
      fromPet: () => { throw new Error('bad pet answer'); },
    };
    const result = racePetWithDesktop(pet.pet, desktop.promise, broken, () => {});
    const expectation = expect(result).rejects.toThrow('bad pet answer');
    pet.resolve('pet-ok');
    await expectation;
  });
});
