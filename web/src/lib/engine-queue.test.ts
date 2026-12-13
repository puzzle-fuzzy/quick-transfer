import { afterEach, describe, expect, test } from 'bun:test';
import { TransferEngine, type TransferView } from './engine';

interface Access { view: TransferView; selected: Map<string, File> }
const engines: TransferEngine[] = [];
afterEach(() => { for (const engine of engines.splice(0)) engine.dispose(); });
function setup() {
  const engine = new TransferEngine();
  engines.push(engine);
  engine.selectFiles([new File(['first'], 'same.txt'), new File(['other'], 'same.txt')]);
  return { engine, access: engine as unknown as Access };
}

describe('待发队列逐项移除', () => {
  test('按记录ID移除一份同名源，不清除另一份或成功历史', async () => {
    const { engine, access } = setup();
    const [first, second] = engine.getSnapshot().files;
    const done = { ...first, id: 'f'.repeat(32), status: 'received' as const };
    access.view.files.push(done);
    engine.removePendingFile(first.id);
    expect(engine.getSnapshot().files.map(file => file.id)).toEqual([second.id, done.id]);
    expect(access.selected.has(first.id)).toBe(false);
    expect(await access.selected.get(second.id)!.text()).toBe('other');
    engine.removePendingFile(done.id);
    expect(engine.getSnapshot().files.at(-1)).toEqual(done);
  });

  test('移除最后一条待重选记录时清除过时提示，保留其他结果', () => {
    const { engine, access } = setup();
    const [first, second] = engine.getSnapshot().files;
    access.view.files[0] = { ...first, status: 'reselect' };
    access.view.files[1] = { ...second, status: 'cancelled' };
    access.view.notice = '房间已恢复，请重新选择要发送的文件。';
    engine.removePendingFile(first.id);
    expect(engine.getSnapshot().notice).toBeNull();
    expect(engine.getSnapshot().files).toEqual([{ ...second, status: 'cancelled' }]);
  });

  test('活动传输、接收端、恢复中及已接收下载副本不能由移除待发操作删除', () => {
    for (const phase of ['creating', 'joining', 'restoring', 'transferring'] as const) {
      const { engine, access } = setup();
      access.view.phase = phase;
      const before = engine.getSnapshot().files;
      engine.removePendingFile(before[0].id);
      expect(engine.getSnapshot().files).toEqual(before);
    }
    const { engine, access } = setup();
    const before = engine.getSnapshot().files;
    access.view.role = 'receiver';
    engine.removePendingFile(before[0].id);
    expect(engine.getSnapshot().files).toEqual(before);
    access.view.role = 'sender';
    access.view.files[0] = { ...before[0], status: 'received', downloadUrl: 'blob:kept' };
    engine.removePendingFile(before[0].id);
    expect(engine.getSnapshot().files[0].downloadUrl).toBe('blob:kept');
  });
});
