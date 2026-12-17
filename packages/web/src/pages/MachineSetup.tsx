// Barrel: MachineSetup.tsx was split into packages/web/src/pages/setup/*, one
// file per piece (the row groups, the collapsed ready list). This file only
// re-exports the page so `./pages/MachineSetup` keeps resolving for the router.
import MachineSetup from './setup/index';

export default MachineSetup;
