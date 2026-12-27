import { describe, expect, it, type vi } from 'vitest';
import { ID, makeClient, run } from './fixtures.js';

describe('sharing, party and rules', () => {
  it('share_journal emits showEntry with page uuid', async () => {
    const { client } = makeClient();
    await run('share_journal', client, { journalId: 'Room 1', pageId: 'Key' });
    expect((client as unknown as { gmEmit: ReturnType<typeof vi.fn> }).gmEmit).toHaveBeenCalledWith(
      'showEntry',
      `JournalEntry.${ID(50)}.JournalEntryPage.${ID(51)}`,
      { force: true },
    );
  });
  it('set_pause emits the client pause event', async () => {
    const { client } = makeClient();
    const emit = (client as unknown as { gmEmit: ReturnType<typeof vi.fn> }).gmEmit;
    const { text } = await run('set_pause', client, { paused: false });
    expect(emit).toHaveBeenCalledWith('pause', false, { broadcast: true });
    expect(text).toContain('Game unpaused.');
  });
  it('set_pause refuses a missing or non-boolean state', async () => {
    const { client } = makeClient();
    const emit = (client as unknown as { gmEmit: ReturnType<typeof vi.fn> }).gmEmit;
    const { text } = await run('set_pause', client, { paused: 'false' });
    expect(text).toContain('true or false');
    expect(emit).not.toHaveBeenCalled();
  });
  it('broadcast_speech sends decoded audio to Talking Actors', async () => {
    const { client } = makeClient();
    const { text } = await run('broadcast_speech', client, {
      audioBase64: Buffer.from('ID3abc').toString('base64'),
      text: 'Hello',
    });
    const fn = (client as unknown as { emitTalkingActorsAudio: ReturnType<typeof vi.fn> })
      .emitTalkingActorsAudio;
    expect(Buffer.from(fn.mock.calls[0][0]).toString()).toBe('ID3abc');
    expect(fn.mock.calls[0][1]).toBe('Hello');
    expect(text).toContain('6 bytes');
  });
  it('list_party shows online and characters', async () => {
    const { client } = makeClient();
    const { text } = await run('list_party', client, {});
    expect(text).toContain('1/3 online');
    expect(text).toContain('"name": "Test Fighter"');
  });
  it('lookup_rule searches world journals', async () => {
    const { client } = makeClient();
    const { text } = await run('lookup_rule', client, { query: 'goblins sleep' });
    expect(text).toContain('Room 1 › Key');
  });
});
