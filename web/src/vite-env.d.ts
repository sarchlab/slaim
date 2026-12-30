declare module "*.css";
declare module "*.svg" {
  const url: string;
  export default url;
}
declare module "*?raw" {
  const text: string;
  export default text;
}
/** What this site was built from (`../build.ts`). */
declare const __BUILD__: { label: string; href: string | null };
