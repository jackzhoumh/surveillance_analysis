import runtime from 'regenerator-runtime';
// Published chart modules use the pre-Babel-8 generator context API.
export default function regeneratorRuntime() {
  return runtime;
}
