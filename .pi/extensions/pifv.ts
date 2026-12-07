// Project-local entry so `pi --approve` discovers PiFileVault and `/reload`
// picks up rebuilt extension code. The implementation stays in one place.
export { default } from "../../extensions/pi-file-tools/index.ts";
