/** Local support UI acceptance, reusing compatibility's isolated API/Vite lifecycle. */
export {};
process.env.QUICK_TRANSFER_COMPAT_SUPPORT = '1';
process.env.QUICK_TRANSFER_COMPAT_PAIRS ??= 'chromium-to-chromium';
await import('./compatibility');
