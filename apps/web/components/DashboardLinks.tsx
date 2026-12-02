import { LinkIncludingShortenedCollectionAndTags } from "@linkwarden/types/global";
import useLocalSettingsStore from "@/store/localSettings";
import {
  ArchivedFormat,
  CollectionIncludingMembersAndLinkCount,
} from "@linkwarden/types/global";
import { useEffect, useRef, useState } from "react";
import unescapeString from "@/lib/client/unescapeString";
import LinkActions from "@/components/LinkViews/LinkComponents/LinkActions";
import LinkDate from "@/components/LinkViews/LinkComponents/LinkDate";
import LinkCollection from "@/components/LinkViews/LinkComponents/LinkCollection";
import Image from "next/image";
import {
  atLeastOneFormatAvailable,
  formatAvailable,
} from "@linkwarden/lib/formatStats";
import { useCollections } from "@linkwarden/router/collections";
import { useUser } from "@linkwarden/router/user";
import { useRouter } from "next/router";
import openLink from "@/lib/client/openLink";
import LinkIcon from "./LinkViews/LinkComponents/LinkIcon";
import LinkPlaceholder from "./LinkViews/LinkComponents/LinkPlaceholder";
import LinkFormats from "./LinkViews/LinkComponents/LinkFormats";
import LinkTypeBadge from "./LinkViews/LinkComponents/LinkTypeBadge";
import LinkPin from "./LinkViews/LinkComponents/LinkPin";
import { Separator } from "./ui/separator";
import { useDraggable } from "@dnd-kit/core";
import { cn } from "@linkwarden/lib/utils";
import { useTranslation } from "next-i18next";

export function DashboardLinks({
  links,
  isLoading,
  type,
}: {
  links?: LinkIncludingShortenedCollectionAndTags[];
  isLoading?: boolean;
  type?: "collection" | "recent";
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  const [showStartFade, setShowStartFade] = useState(false);
  const [showEndFade, setShowEndFade] = useState(false);

  const updateScrollState = () => {
    const el = scrollRef.current;
    if (!el) return;

    // scrollLeft is negative in right-to-left layouts, so measure the
    // distance from the start edge instead
    const scrolled = Math.abs(el.scrollLeft);

    setShowStartFade(scrolled > 0);
    setShowEndFade(el.scrollWidth - el.clientWidth - scrolled > 1);
  };

  useEffect(() => {
    updateScrollState();

    const observer = new ResizeObserver(updateScrollState);
    if (scrollRef.current) observer.observe(scrollRef.current);
    if (contentRef.current) observer.observe(contentRef.current);

    return () => observer.disconnect();
  }, []);

  return (
    <div className="relative w-full min-h-fit">
      <div
        ref={scrollRef}
        onScroll={updateScrollState}
        className={`flex overflow-x-auto overflow-y-hidden hide-scrollbar w-full min-h-fit isolate`}
      >
        <div ref={contentRef} className="flex gap-3 min-h-fit">
          {isLoading ? (
            <div className="flex flex-col gap-4 min-w-60 w-60">
              <div className="skeleton h-40 w-full"></div>
              <div className="skeleton h-3 w-2/3"></div>
              <div className="skeleton h-3 w-full"></div>
              <div className="skeleton h-3 w-full"></div>
              <div className="skeleton h-3 w-1/3"></div>
            </div>
          ) : (
            links?.map((e, i) => <Card key={i} link={e} dashboardType={type} />)
          )}
        </div>
      </div>
      <div
        className={cn(
          "absolute start-0 inset-y-0 w-6 bg-gradient-to-r rtl:bg-gradient-to-l from-base-100 to-transparent pointer-events-none transition-opacity duration-200",
          showStartFade ? "opacity-100" : "opacity-0"
        )}
      />
      <div
        className={cn(
          "absolute end-0 inset-y-0 w-6 bg-gradient-to-l rtl:bg-gradient-to-r from-base-100 to-transparent pointer-events-none transition-opacity duration-200",
          showEndFade ? "opacity-100" : "opacity-0"
        )}
      />
    </div>
  );
}

type Props = {
  link: LinkIncludingShortenedCollectionAndTags;
  editMode?: boolean;
  dashboardType?: "collection" | "recent";
};

export function Card({ link, editMode, dashboardType }: Props) {
  const { t } = useTranslation();

  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `${link.id}-${dashboardType}`,
    data: {
      linkId: link.id,
      link,
      dashboardType,
    },
  });
  const { data: collections = [] } = useCollections();

  const { data: user } = useUser();

  const {
    settings: { show },
  } = useLocalSettingsStore();

  const router = useRouter();
  const isPublicRoute = router.pathname.startsWith("/public") ? true : false;

  const [collection, setCollection] =
    useState<CollectionIncludingMembersAndLinkCount>(
      collections.find(
        (e) => e.id === link.collection.id
      ) as CollectionIncludingMembersAndLinkCount
    );

  useEffect(() => {
    setCollection(
      collections.find(
        (e) => e.id === link.collection.id
      ) as CollectionIncludingMembersAndLinkCount
    );
  }, [collections, link]);

  const [linkModal, setLinkModal] = useState(false);

  const [scriptWarningUrl, setScriptWarningUrl] = useState<string | null>(null);

  return (
    <div
      ref={setNodeRef}
      className={cn(
        isDragging ? "opacity-30" : "opacity-100",
        "relative group touch-manipulation select-none"
      )}
    >
      <div
        className={`min-w-60 w-60 border border-solid border-neutral-content bg-base-200 duration-100 rounded-xl relative group h-full`}
      >
        <div
          className="rounded-xl cursor-pointer h-full w-full flex flex-col justify-between"
          onClick={() =>
            !editMode &&
            openLink(link, user, () => setLinkModal(true), setScriptWarningUrl)
          }
          {...listeners}
          {...attributes}
        >
          {show.image && (
            <div>
              <div className={`relative rounded-t-xl h-40 overflow-hidden`}>
                {formatAvailable(link, "preview") ? (
                  <Image
                    src={`/api/v1/archives/${link.id}?format=${ArchivedFormat.jpeg}&preview=true&updatedAt=${link.updatedAt}`}
                    width={1280}
                    height={720}
                    alt=""
                    className={`rounded-t-xl select-none object-cover z-10 h-40 w-full shadow opacity-80 scale-105`}
                    style={show.icon ? { filter: "blur(1px)" } : undefined}
                    draggable="false"
                    onError={(e) => {
                      const target = e.target as HTMLElement;
                      target.style.display = "none";
                    }}
                    unoptimized
                  />
                ) : link.preview === "unavailable" ? (
                  <LinkPlaceholder
                    link={link}
                    className="h-40"
                    blur={show.icon}
                  />
                ) : (
                  <div
                    className={`h-40 bg-opacity-80 skeleton rounded-none`}
                  ></div>
                )}
                {show.icon && (
                  <div className="absolute top-0 left-0 right-0 bottom-0 rounded-t-xl flex items-center justify-center rounded-md">
                    <LinkIcon link={link} />
                  </div>
                )}
                {show.preserved_formats &&
                  link.type === "url" &&
                  atLeastOneFormatAvailable(link) && (
                    <div className="absolute bottom-0 end-0 m-2 bg-base-200 bg-opacity-60 px-1 rounded-md">
                      <LinkFormats link={link} />
                    </div>
                  )}
              </div>
              <Separator />
            </div>
          )}

          <div className="flex flex-col justify-between h-full min-h-11">
            <div className="p-3 flex flex-col justify-between h-full gap-2">
              {show.name && (
                <p className="line-clamp-2 w-full text-primary text-sm">
                  <bdi>{unescapeString(link.name)}</bdi>
                </p>
              )}

              {show.link && (
                <LinkTypeBadge
                  link={link}
                  onOpenScriptLink={setScriptWarningUrl}
                />
              )}
            </div>

            {(show.collection || show.date) && (
              <div>
                <Separator className="mb-1" />

                <div className="flex justify-between items-center text-xs text-neutral px-3 pb-1 gap-2">
                  {show.collection && !isPublicRoute && (
                    <div className="cursor-pointer truncate">
                      <LinkCollection
                        link={link}
                        collection={collection}
                        isPublicRoute={false}
                      />
                    </div>
                  )}
                  {show.date && <LinkDate link={link} />}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Overlay on hover */}
        <div className="absolute pointer-events-none top-0 left-0 right-0 bottom-0 bg-base-100 bg-opacity-0 group-hover:bg-opacity-20 group-focus-within:opacity-20 rounded-xl duration-100"></div>
        <LinkActions
          link={link}
          t={t}
          linkModal={linkModal}
          setLinkModal={(e) => setLinkModal(e)}
          scriptWarningUrl={scriptWarningUrl}
          setScriptWarningUrl={(url) => setScriptWarningUrl(url)}
          className="absolute top-3 end-3 group-hover:opacity-100 group-focus-within:opacity-100 opacity-0 duration-100 text-neutral z-20"
        />
        {!isPublicRoute && <LinkPin link={link} />}
      </div>
    </div>
  );
}
