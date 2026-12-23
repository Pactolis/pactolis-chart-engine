/**
 * `launchOptions` for `test.use`. Playwright replaces the config's `launchOptions` as a whole,
 * so a spec that only sets `args` would drop the CHROMIUM_PATH browser from playwright.config.ts.
 */
export function chromiumLaunchOptions(args: readonly string[]): { args: string[]; executablePath?: string } {
  const executablePath = process.env.CHROMIUM_PATH;
  return { args: [...args], ...(executablePath ? { executablePath } : {}) };
}
