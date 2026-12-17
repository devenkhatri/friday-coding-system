import { get } from '../registry.js';
import { registerBrowserTools } from './browser.js';
import { registerClipboardTools } from './clipboard.js';
import { registerFsTools } from './fs.js';
import { registerGoalTools } from './goals.js';
import { registerInputTools } from './input.js';
import { registerScreenTools } from './screen.js';
import { registerSkillTools } from './skills.js';
import { registerSystemTools } from './system.js';
import { registerWindowTools } from './windows.js';

// Every tool the operator can use. Safe to call twice.
export function registerAllTools(): void {
  if (get('screen.shot')) return;
  registerScreenTools();
  registerInputTools();
  registerWindowTools();
  registerClipboardTools();
  registerFsTools();
  registerSystemTools();
  registerBrowserTools();
  registerGoalTools();
  registerSkillTools();
}
