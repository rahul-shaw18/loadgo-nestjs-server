/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion -- test doubles */
import {
  classifyTransition,
  TripStatusRegistryService,
} from './trip-status-registry.service';

describe('classifyTransition', () => {
  it.each([
    [null, 2, 'apply'],
    [1, 2, 'apply'],
    [2, 4, 'apply'],
    [4, 5, 'apply'],
    [1, 6, 'apply'],
    [2, 2, 'duplicate'],
    [4, 2, 'duplicate'],
    [5, 4, 'conflict'],
    [6, 4, 'conflict'],
    [8, 6, 'conflict'],
    [1, 4, 'conflict'],
    [2, 5, 'conflict'],
  ])('%p -> %p is %p', (current, target, verdict) => {
    expect(classifyTransition(current as number | null, target as number)).toBe(
      verdict,
    );
  });
});

describe('TripStatusRegistryService', () => {
  let registry: TripStatusRegistryService;
  beforeEach(() => {
    registry = new TripStatusRegistryService();
  });

  it('broadcasts the first REST update and skips an exact repeat', () => {
    expect(registry.checkRemoteUpdate(1, 4).broadcast).toBe(true);
    registry.recordBroadcast(1, 4);
    expect(registry.checkRemoteUpdate(1, 4).broadcast).toBe(false);
  });

  it('skips updates that arrive after the trip ended', () => {
    registry.recordBroadcast(1, 5);
    expect(registry.checkRemoteUpdate(1, 4).broadcast).toBe(false);
    expect(registry.checkRemoteUpdate(1, 2).broadcast).toBe(false);
  });

  it('skips a REST callback while the socket handler writes the same status', () => {
    registry.beginLocalWrite(1, 2);
    expect(registry.checkRemoteUpdate(1, 2).broadcast).toBe(false);
    expect(registry.checkRemoteUpdate(1, 6).broadcast).toBe(true);
    registry.endLocalWrite(1, 2);
    expect(registry.checkRemoteUpdate(1, 2).broadcast).toBe(true);
  });

  it('still broadcasts a forward jump PHP reports (2 -> 5)', () => {
    registry.recordBroadcast(1, 2);
    expect(registry.checkRemoteUpdate(1, 5).broadcast).toBe(true);
    expect(registry.checkRemoteUpdate(1, 2).broadcast).toBe(false);
  });

  it('starts afresh after reset (new offer cycle)', () => {
    registry.recordBroadcast(1, 7);
    registry.reset(1);
    expect(registry.checkRemoteUpdate(1, 2).broadcast).toBe(true);
  });
});
