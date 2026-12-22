import { LinkIncludingShortenedCollectionAndTags } from "@linkwarden/types/global";
import Link from "next/link";
import React, { useMemo } from "react";
import { useUser } from "@linkwarden/router/user";
import { handleLinkAnchorClick } from "@/lib/client/openLink";

function LinkTypeBadge({
  link,
  onOpenScriptLink,
}: {
  link: LinkIncludingShortenedCollectionAndTags;
  onOpenScriptLink: (url: string) => void;
}) {
  const { data: user } = useUser();

  // Worked out while rendering rather than in an effect, which would draw a card
  // with the shorter fallback badge first. A reorder that moves a card to another
  // row or column mounts it again, and the list measures it right then.
  const url = useMemo(() => {
    if (link.type !== "url" || !link.url) return "";

    try {
      return new URL(link.url).host.toLowerCase();
    } catch {
      return "";
    }
  }, [link.type, link.url]);

  const typeIcon = () => {
    switch (link.type) {
      case "pdf":
        return "bi-file-earmark-pdf";
      case "image":
        return "bi-file-earmark-image";
      case "monolith":
        return "bi-filetype-html";
      default:
        return "bi-link-45deg";
    }
  };

  return link.url && url ? (
    <Link
      href={link.url || ""}
      target="_blank"
      title={link.url || ""}
      onClick={(e) => {
        e.stopPropagation();
        handleLinkAnchorClick(e, link, user, onOpenScriptLink);
      }}
      className="flex gap-1 item-center select-none text-neutral hover:opacity-70 duration-100 max-w-full w-fit"
    >
      <i className="bi-link-45deg text-lg leading-none"></i>
      <p className="text-xs truncate">{url}</p>
    </Link>
  ) : (
    <div className="flex gap-1 item-center select-none text-neutral duration-100 max-w-full w-fit">
      <i className={typeIcon() + ` text-md leading-none`}></i>
      <p className="text-xs truncate">
        {link.type === "monolith" ? "html" : link.type}
      </p>
    </div>
  );
}

export default React.memo(LinkTypeBadge);
