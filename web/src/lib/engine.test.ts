import { afterEach, describe, expect, test } from "bun:test";
import { TransferEngine } from "./engine";
import { MAX_FILE_SIZE, MAX_FILES } from "./protocol";

const engines: TransferEngine[] = [];
afterEach(() => { for (const engine of engines.splice(0)) engine.dispose(); });

function engine() {
  const value = new TransferEngine();
  engines.push(value);
  return value;
}

function sizedFile(name: string, size: number): File {
  const value = new File([], name);
  // 测试边界不分配300 MB真实内存；文件内容读取由真实浏览器验收覆盖。
  Object.defineProperty(value, "size", { value: size });
  return value;
}

describe("选择文件与产品大小边界", () => {
  test("选择中文、零字节和恰好300 MB文件后保留独立待发送项", () => {
    const value = engine();
    value.selectFiles([sizedFile("中文.txt", 1), sizedFile("empty.bin", 0), sizedFile("limit.bin", MAX_FILE_SIZE)]);
    const view = value.getSnapshot();
    expect(view.files.map(({ name, size }) => ({ name, size }))).toEqual([
      { name: "中文.txt", size: 1 }, { name: "empty.bin", size: 0 }, { name: "limit.bin", size: MAX_FILE_SIZE },
    ]);
    expect(new Set(view.files.map((file) => file.id)).size).toBe(3);
    expect(view.files.every((file) => file.status === "pending")).toBe(true);
    expect(view.error).toBeNull();
  });

  test("混合选择超限文件时保留合规文件并给出明确原因", () => {
    const value = engine();
    value.selectFiles([sizedFile("accepted.bin", 10), sizedFile("oversized.bin", MAX_FILE_SIZE + 1)]);
    expect(value.getSnapshot().files.map((file) => file.name)).toEqual(["accepted.bin"]);
    expect(value.getSnapshot().error).toContain("超过 300 MB");
  });

  test("全超限或文件数超限不会丢失已经选择的合规文件", () => {
    const value = engine();
    value.selectFiles([sizedFile("keep.bin", 10)]);
    const before = value.getSnapshot().files;
    value.selectFiles([sizedFile("oversized.bin", MAX_FILE_SIZE + 1)]);
    expect(value.getSnapshot().files).toEqual(before);
    value.selectFiles(Array.from({ length: MAX_FILES + 1 }, (_, index) => sizedFile(`${index}.bin`, 1)));
    expect(value.getSnapshot().files).toEqual(before);
    expect(value.getSnapshot().error).toContain("32");
  });
});
