// Barrel: the Health tab was split into pages/settings/health/*, one file per
// piece (the grouped checklist, a row, the step panel, the Git identity form).
// This file only re-exports the tab so `./Health` keeps resolving for the
// settings page and for anything else that imported it.
import Health from './health/index';

export default Health;
