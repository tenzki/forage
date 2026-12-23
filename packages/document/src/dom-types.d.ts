// This package typechecks without the DOM library so it cannot reach `window` or `document`.
// Parse rules still receive an element; this is the only part of it they may use.
interface HTMLElement {
  getAttribute(name: string): string | null
}
