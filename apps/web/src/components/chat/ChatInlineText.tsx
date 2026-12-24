import { Children, cloneElement, isValidElement, type ReactNode } from "react";
import { CAFE_THREAD_ID_PREFIX, type ServerProviderSkill } from "@cafecode/contracts";

import { findChatReferences } from "../../chatReferences";
import { splitPromptIntoComposerSegments } from "../../composer-editor-mentions";
import { ChatReference } from "./ChatReference";
import { formatProviderSkillDisplayName } from "../../providerSkillPresentation";
import {
  COMPOSER_INLINE_CHIP_ICON_CLASS_NAME,
  COMPOSER_INLINE_CHIP_LABEL_CLASS_NAME,
  COMPOSER_INLINE_SKILL_CHIP_CLASS_NAME,
  SKILL_CHIP_ICON_SVG,
} from "../composerInlineChip";

type InlineSkill = Pick<ServerProviderSkill, "name" | "displayName">;

export function ChatInlineText(props: {
  text: string;
  skills?: ReadonlyArray<InlineSkill>;
  composer?: boolean;
}) {
  if (
    !props.text.includes(CAFE_THREAD_ID_PREFIX) &&
    (!props.skills?.length || !props.text.includes("$"))
  ) {
    return props.text;
  }
  const nodes: ReactNode[] = [];
  let offset = 0;
  for (const segment of splitPromptIntoComposerSegments(props.text, "message")) {
    if (segment.type === "text") {
      nodes.push(segment.text);
      offset += segment.text.length;
    } else if (segment.type === "chat") {
      nodes.push(
        <ChatReference
          key={`${offset}:${segment.threadId}`}
          threadId={segment.threadId}
          composer={props.composer ?? false}
        />,
      );
      offset += segment.threadId.length;
    } else {
      const skill = props.skills?.find((candidate) => candidate.name === segment.name);
      const rawText = `$${segment.name}`;
      nodes.push(
        skill ? (
          <SkillChip key={`${offset}:${rawText}`} skill={skill} rawText={rawText} />
        ) : (
          rawText
        ),
      );
      offset += rawText.length;
    }
  }
  return nodes;
}

export function renderInlineMarkdownChildren(
  children: ReactNode,
  skills: ReadonlyArray<InlineSkill>,
): ReactNode {
  return Children.map(children, (child) => {
    if (typeof child === "string") {
      return <ChatInlineText text={child} skills={skills} />;
    }
    if (!isValidElement<{ children?: ReactNode }>(child)) {
      return child;
    }
    // Agents often put a single ID in backticks. Keep commands, fenced code,
    // link labels/destinations, and math under their own renderers.
    if (child.type === "code" && typeof child.props.children === "string") {
      const code = child.props.children;
      const [reference] = findChatReferences(code);
      if (reference?.threadId === code) return <ChatReference threadId={reference.threadId} />;
    }
    if (child.type !== "em" && child.type !== "strong" && child.type !== "del") {
      return child;
    }
    return cloneElement(
      child,
      undefined,
      renderInlineMarkdownChildren(child.props.children, skills),
    );
  });
}

function SkillChip(props: { skill: InlineSkill; rawText: string }) {
  return (
    <span className="inline-flex align-middle leading-none">
      <span className="sr-only">{props.rawText}</span>
      <span aria-hidden="true" className={COMPOSER_INLINE_SKILL_CHIP_CLASS_NAME}>
        <span
          aria-hidden="true"
          className={COMPOSER_INLINE_CHIP_ICON_CLASS_NAME}
          dangerouslySetInnerHTML={{ __html: SKILL_CHIP_ICON_SVG }}
        />
        <span className={COMPOSER_INLINE_CHIP_LABEL_CLASS_NAME}>
          {formatProviderSkillDisplayName(props.skill)}
        </span>
      </span>
    </span>
  );
}
