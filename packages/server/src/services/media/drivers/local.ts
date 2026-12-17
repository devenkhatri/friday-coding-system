// The Local provider: ComfyUI for clips and stills, an OpenAI-compatible speech
// server for voice. The implementation is in local/; drivers/index.ts imports
// the driver from here.
export { localDriver, LOCAL_MODELS, WAN_MODEL, LTX_MODEL, FLUX_MODEL, KOKORO_MODEL } from './local/driver.js';
