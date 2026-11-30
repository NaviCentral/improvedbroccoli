/** A stylesheet: a CSS Module's class names (`import s from './x.module.css'`), or nothing used (`import './tokens.css'`). */
declare module '*.css' {
  const classes: Readonly<Record<string, string>>;
  export default classes;
}
