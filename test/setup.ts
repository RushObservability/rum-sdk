import { Storage } from 'happy-dom'

// Node 25+ defines a global localStorage (undefined without
// --localstorage-file) that stops happy-dom from installing its own.
if (!globalThis.localStorage) {
  Object.defineProperty(globalThis, 'localStorage', { value: new Storage(), configurable: true, writable: true })
}
