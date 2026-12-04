// A file imported as text (`./x.tsv?raw`), as vite reads it.
declare module "*?raw" {
  const text: string;
  export default text;
}
