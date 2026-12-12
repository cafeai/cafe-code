import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { remarkChatMath } from "./remarkChatMath";

// Share the renderer's block and inline grammar when checking source ranges
// before display or clipboard normalization. No document state is retained.
export const chatMarkdownSource = unified()
  .use(remarkParse)
  .use(remarkGfm, { singleTilde: false })
  .use(remarkChatMath)
  .freeze();
