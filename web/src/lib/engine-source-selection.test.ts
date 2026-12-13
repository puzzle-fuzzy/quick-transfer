import { afterEach, describe, expect, test } from 'bun:test';
import { TransferEngine, type TransferView } from './engine';

interface Access { view: TransferView; selected: Map<string, File> }
const engines: TransferEngine[] = [];
afterEach(() => { for (const engine of engines.splice(0)) engine.dispose(); });
function setup() {
  const engine = new TransferEngine();
  engines.push(engine);
  return { engine, access: engine as unknown as Access };
}

describe('添加文件与显式重新选择源文件', () => {
  test('普通添加同名同大小的不同源文件时保留两份源，不静默替换待发文件', async () => {
    const { engine, access } = setup();
    engine.selectFiles([new File(['old'], 'same.txt')]);
    const first = engine.getSnapshot().files[0].id;
    engine.selectFiles([new File(['new'], 'same.txt')]);
    const rows = engine.getSnapshot().files;
    expect(rows).toHaveLength(2);
    expect(rows[0].id).toBe(first);
    expect(rows[1].id).not.toBe(first);
    expect(await access.selected.get(first)!.text()).toBe('old');
    expect(await access.selected.get(rows[1].id)!.text()).toBe('new');
  });

  test('仅显式指定的重选记录复用逻辑ID，同名的其他记录不受影响', async () => {
    const { engine, access } = setup();
    engine.selectFiles([new File(['old'], 'same.txt'), new File(['two'], 'same.txt')]);
    const [first, second] = engine.getSnapshot().files;
    access.view.files[0] = { ...first, status: 'reselect' };
    access.view.files[1] = { ...second, status: 'reselect' };
    engine.selectFiles([new File(['new'], 'same.txt')], [second.id]);
    const rows = engine.getSnapshot().files;
    expect(rows).toHaveLength(2);
    expect(rows[0].status).toBe('reselect');
    expect(rows[1].id).toBe(second.id);
    expect(rows[1].status).toBe('pending');
    expect(await access.selected.get(first.id)!.text()).toBe('old');
    expect(await access.selected.get(second.id)!.text()).toBe('new');
  });

  test('已经成功或因旧副本冲突而要求添加为新文件的记录不能被重选覆盖', () => {
    const { engine, access } = setup();
    engine.selectFiles([new File(['old'], 'same.txt')]);
    const old = engine.getSnapshot().files[0];
    access.view.files[0] = { ...old, status: 'received' };
    engine.selectFiles([new File(['new'], 'same.txt')], [old.id]);
    expect(engine.getSnapshot().files[0].status).toBe('received');
    expect(engine.getSnapshot().files[1].id).not.toBe(old.id);
    const retry = engine.getSnapshot().files[1];
    access.view.files[1] = { ...retry, status: 'reselect', errorCode: 'ALREADY_RECEIVED' };
    engine.selectFiles([new File(['new'], 'same.txt')], [retry.id]);
    expect(engine.getSnapshot().files).toHaveLength(3);
    expect(engine.getSnapshot().files[1].errorCode).toBe('ALREADY_RECEIVED');
    expect(engine.getSnapshot().files[2].id).not.toBe(retry.id);
  });
});
