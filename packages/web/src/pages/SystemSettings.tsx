// Barrel: SystemSettings.tsx was split into packages/web/src/pages/settings/*,
// one file per tab. This file only re-exports the page so `./pages/SystemSettings`
// keeps resolving for the router and for anything else that imported it.
import SystemSettings from './settings';

export default SystemSettings;
