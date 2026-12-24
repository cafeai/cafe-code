import type { ThreadId } from "@cafecode/contracts";
import {
  $applyNodeReplacement,
  DecoratorNode,
  type NodeKey,
  type SerializedLexicalNode,
} from "lexical";
import { ChatReference } from "./chat/ChatReference";

type SerializedChatReference = SerializedLexicalNode & { threadId: ThreadId };

/** The title is live presentation only. Drafts, clipboard and provider text
 * always come from the original reference, including while a chat is missing. */
export class ComposerChatReferenceNode extends DecoratorNode<React.ReactElement> {
  __threadId: ThreadId;

  static override getType() {
    return "composer-chat-reference";
  }
  static override clone(node: ComposerChatReferenceNode) {
    return new ComposerChatReferenceNode(node.__threadId, node.__key);
  }
  static override importJSON(node: SerializedChatReference) {
    return $createComposerChatReferenceNode(node.threadId).updateFromJSON(node);
  }
  constructor(threadId: ThreadId, key?: NodeKey) {
    super(key);
    this.__threadId = threadId;
  }
  override exportJSON(): SerializedChatReference {
    return { ...super.exportJSON(), threadId: this.__threadId };
  }
  override createDOM() {
    const dom = document.createElement("span");
    dom.className = "select-none";
    dom.spellcheck = false;
    return dom;
  }
  override updateDOM() {
    return false;
  }
  override getTextContent() {
    return this.__threadId;
  }
  override isInline() {
    return true;
  }
  override decorate() {
    return <ChatReference threadId={this.__threadId} composer />;
  }
}

export function $createComposerChatReferenceNode(threadId: ThreadId) {
  return $applyNodeReplacement(new ComposerChatReferenceNode(threadId));
}
