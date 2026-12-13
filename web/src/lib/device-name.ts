/** 设备名称只是当前房间的临时标签，不用作可信身份或授权依据。 */
export function newDeviceName(): string {
  const agent = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  const kind = /iPhone|iPad|iPod/i.test(agent) ? 'iPhone/iPad' : /Android/i.test(agent) ? 'Android' : /Windows/i.test(agent) ? 'Windows' : /Macintosh|Mac OS/i.test(agent) ? 'Mac' : /Linux/i.test(agent) ? 'Linux' : '浏览器';
  const suffix = Array.from(crypto.getRandomValues(new Uint8Array(2)), byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
  return `${kind} ${suffix}`;
}

export function validDeviceName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 40 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
}
