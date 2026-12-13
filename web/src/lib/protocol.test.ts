import { describe, expect, test } from "bun:test";
import { MAX_FILE_SIZE, MAX_FILES, safeName, validFiles } from "./protocol";

const file = (size: number, id = "a".repeat(32)) => ({ id, name: "测试文件.bin", size });

describe("跨端文件清单边界", () => {
  test("允许空文件和恰好300 MB，拒绝超出一个字节", () => {
    expect(validFiles([file(0)])).toBe(true);
    expect(validFiles([file(MAX_FILE_SIZE)])).toBe(true);
    expect(validFiles([file(MAX_FILE_SIZE + 1)])).toBe(false);
  });

  test("拒绝负数、小数、不精确整数和重复文件标识", () => {
    for (const size of [-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(validFiles([file(size)])).toBe(false);
    }
    expect(validFiles([file(1), file(2)])).toBe(false);
  });

  test("限制清单数量并拒绝畸形或缺失字段", () => {
    const list = Array.from({ length: MAX_FILES }, (_, index) => file(1, (index + 1).toString(16).padStart(32, "0")));
    expect(validFiles(list)).toBe(true);
    expect(validFiles([...list, file(1, "f".repeat(32))])).toBe(false);
    for (const value of [null, {}, [], [null], [{ name: "x", size: 0 }], [file(1, "../x")], [file(1, "0".repeat(32))], [{ ...file(1), name: "" }]]) {
      expect(validFiles(value)).toBe(false);
    }
  });

  test("接收文件名不带路径和控制字符，保留可识别的中文名称", () => {
    expect(safeName("中文 文件.txt")).toBe("中文 文件.txt");
    expect(safeName("../目录\\文件\u0000.txt")).toBe(".._目录_文件_.txt");
    expect(safeName("")).toBe("未命名文件");
  });
});
