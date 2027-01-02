import {
  AccountSettings,
  CollectionIncludingMembersAndLinkCount,
  LinkIncludingShortenedCollectionAndTags,
  Sort,
  ViewMode,
} from "@linkwarden/types/global";
import { useRouter } from "next/router";
import React, {
  Fragment,
  ReactElement,
  useCallback,
  useEffect,
  useState,
} from "react";
import Link from "next/link";
import MainLayout from "@/layouts/MainLayout";
import ProfilePhoto from "@/components/ProfilePhoto";
import usePermissions from "@/hooks/usePermissions";
import useTheme from "@/hooks/useTheme";
import NoLinksFound from "@/components/NoLinksFound";
import getPublicUserData from "@/lib/client/getPublicUserData";
import EditCollectionModal from "@/components/ModalContent/EditCollectionModal";
import EditCollectionSharingModal from "@/components/ModalContent/EditCollectionSharingModal";
import DeleteCollectionModal from "@/components/ModalContent/DeleteCollectionModal";
import NewCollectionModal from "@/components/ModalContent/NewCollectionModal";
import ConfirmationModal from "@/components/ConfirmationModal";
import { isDangerousLinkUrl } from "@linkwarden/lib/isDangerousLinkUrl";
import getServerSideProps from "@/lib/client/getServerSideProps";
import { useTranslation } from "next-i18next";
import LinkListOptions from "@/components/LinkListOptions";
import { useCollections } from "@linkwarden/router/collections";
import { useUser } from "@linkwarden/router/user";
import { useLinks, useReorderLink } from "@linkwarden/router/links";
import { arrayMove } from "@dnd-kit/sortable";
import toast from "react-hot-toast";
import { useRegisterLinkReorder } from "@/lib/client/linkReorder";
import Links from "@/components/LinkViews/Links";
import Icon from "@/components/Icon";
import CollectionCard from "@/components/CollectionCard";
import { IconWeight } from "@phosphor-icons/react";
import PageHeader from "@/components/PageHeader";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { NextPageWithLayout } from "../_app";
import useLinkSort from "@/hooks/useLinkSort";
import useCollectionParents from "@/hooks/useCollectionParents";

const Page: NextPageWithLayout = () => {
  const { t } = useTranslation();
  const router = useRouter();

  const { data: collections = [] } = useCollections();

  const [sortBy, setSortBy] = useLinkSort(true);

  const {
    links: fetchedLinks,
    data,
    queryString,
  } = useLinks({
    sort: sortBy,
    collectionId: Number(router.query.id),
  });

  // dnd-kit ends a drag in the render that handles the drop, which puts every card
  // the drag pushed aside back in its old place. The cache only passes the new order
  // on a task later, so the cards would slide back and then jump to where they were
  // dropped. The dropped order is shown from that first render instead, until the
  // cache has it too.
  const [drop, setDrop] = useState<{
    from: LinkIncludingShortenedCollectionAndTags[];
    to: LinkIncludingShortenedCollectionAndTags[];
  }>();

  const links = drop?.from === fetchedLinks ? drop.to : fetchedLinks;

  const [activeLink, setActiveLink] =
    useState<LinkIncludingShortenedCollectionAndTags | null>(null);

  const [activeCollection, setActiveCollection] =
    useState<CollectionIncludingMembersAndLinkCount>();

  const permissions = usePermissions(activeCollection?.id as number);
  const parents = useCollectionParents(activeCollection?.id);

  useEffect(() => {
    setActiveCollection(
      collections.find((e) => e.id === Number(router.query.id))
    );
  }, [router, collections]);

  const { data: user } = useUser();
  const theme = useTheme();

  const [collectionOwner, setCollectionOwner] = useState<
    Partial<AccountSettings>
  >({});

  useEffect(() => {
    const fetchOwner = async () => {
      if (activeCollection && activeCollection.ownerId !== user?.id) {
        const owner = await getPublicUserData(
          activeCollection.ownerId as number
        );
        setCollectionOwner(owner);
      } else if (activeCollection && activeCollection.ownerId === user?.id) {
        setCollectionOwner({
          id: user?.id as number,
          name: user?.name,
          username: user?.username as string,
          image: user?.image as string,
          archiveAsScreenshot: user?.archiveAsScreenshot as boolean,
          archiveAsMonolith: user?.archiveAsMonolith as boolean,
          archiveAsPDF: user?.archiveAsPDF as boolean,
        });
      }
    };

    fetchOwner();
  }, [activeCollection]);

  const [editCollectionModal, setEditCollectionModal] = useState(false);
  const [newCollectionModal, setNewCollectionModal] = useState(false);
  const [editCollectionSharingModal, setEditCollectionSharingModal] =
    useState(false);
  const [deleteCollectionModal, setDeleteCollectionModal] = useState(false);
  const [openAllWarning, setOpenAllWarning] = useState(false);
  const [editMode, setEditMode] = useState(false);

  // A script-scheme link (javascript:/data:/vbscript:) that the current viewer
  // did not create is a stored-XSS risk; "Open all Links" warns once before
  // including those in the batch. The link's own author is never warned.
  const isUnverifiedScriptLink = (
    link: LinkIncludingShortenedCollectionAndTags
  ) =>
    isDangerousLinkUrl(link.url) &&
    !(!!user?.id && user.id === link.createdById);

  const openAllLinks = () => {
    let blocked = false;

    for (const link of links) {
      if (!link.url) continue;

      const openedWindow = window.open(link.url, "_blank");

      if (openedWindow) {
        (openedWindow as { blur: () => void }).blur();
      } else {
        blocked = true;
      }
    }

    window.focus();

    if (blocked) {
      alert(t("popups_blocked_open_all_links"));
    }
  };

  useEffect(() => {
    if (editMode) return setEditMode(false);
  }, [router]);

  const [viewMode, setViewMode] = useState<ViewMode>(
    (localStorage.getItem("viewMode") as ViewMode) || ViewMode.Card
  );

  const reorderLink = useReorderLink();

  const canReorder =
    sortBy === Sort.Custom &&
    !editMode &&
    (permissions === true || !!permissions?.canUpdate);

  // dnd-kit reports which link was dragged and which one it was let go over. Settling
  // the list first and then reading off the neighbour above the link's new home gives
  // the same answer for a drag in either direction, which is all the route wants.
  const handleReorder = useCallback(
    (draggedLinkId: number, droppedOnLinkId: number) => {
      const from = links.findIndex((e) => e.id === draggedLinkId);
      const to = links.findIndex((e) => e.id === droppedOnLinkId);

      if (from === -1 || to === -1 || from === to) return;

      const settled = arrayMove(links, from, to);
      const landedAt = settled.findIndex((e) => e.id === draggedLinkId);

      setDrop({ from: fetchedLinks, to: settled });

      reorderLink.mutate(
        {
          linkId: draggedLinkId,
          beforeId:
            landedAt > 0 ? (settled[landedAt - 1].id as number) : undefined,
          queryParams: queryString,
        },
        // The card springs back on a failure, which on its own looks like a glitch.
        { onError: (error) => toast.error(error.message) }
      );
    },
    // mutate is stable, so the handler only changes when the list does.
    [links, fetchedLinks, queryString, reorderLink.mutate]
  );

  useRegisterLinkReorder(canReorder ? handleReorder : null);

  return (
    <div
      className="p-5 flex gap-3 flex-col"
      style={{
        backgroundImage: `linear-gradient(${activeCollection?.color}20 0%, ${
          theme === "dark" ? "#262626" : "#f3f4f6"
        } 13rem, ${theme === "dark" ? "#171717" : "#ffffff"} 100%)`,
      }}
    >
      {activeCollection && (
        <div className="flex gap-3 items-start justify-between">
          <div className="flex items-center gap-2">
            {activeCollection.icon ? (
              <Icon
                icon={activeCollection.icon}
                size={45}
                weight={
                  (activeCollection.iconWeight || "regular") as IconWeight
                }
                color={activeCollection.color}
              />
            ) : (
              <i
                className="bi-folder-fill text-3xl"
                style={{ color: activeCollection.color }}
              />
            )}

            <div className="min-w-0">
              {parents.length > 0 && (
                <nav
                  aria-label={t("collection_path")}
                  className="flex flex-wrap items-center gap-x-1 text-sm text-neutral"
                >
                  {parents.map((parent) => (
                    <Fragment key={parent.id}>
                      <Link
                        href={`/collections/${parent.id}`}
                        className="hover:underline"
                      >
                        {parent.name}
                      </Link>
                      <span aria-hidden>/</span>
                    </Fragment>
                  ))}
                </nav>
              )}
              <p className="sm:text-3xl text-2xl w-full py-1 break-words hyphens-auto font-thin">
                {activeCollection?.name}
              </p>
            </div>
          </div>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                asChild
                variant="ghost"
                size="icon"
                className="mt-2 text-neutral cursor-pointer"
                onMouseDown={(e) => e.preventDefault()}
                title={t("more")}
              >
                <i className="bi-three-dots text-xl" />
              </Button>
            </DropdownMenuTrigger>

            <DropdownMenuContent
              sideOffset={4}
              align="end"
              className="bg-base-200 border border-neutral-content rounded-box p-1"
            >
              <DropdownMenuItem
                onClick={() => {
                  if (links.some(isUnverifiedScriptLink)) {
                    setOpenAllWarning(true);
                  } else {
                    openAllLinks();
                  }
                }}
              >
                <i className="bi-box-arrow-up-right" />
                {t("open_all_links")}
              </DropdownMenuItem>

              {permissions === true && (
                <DropdownMenuItem onClick={() => setEditCollectionModal(true)}>
                  <i className="bi-pencil-square" />
                  {t("edit_collection_info")}
                </DropdownMenuItem>
              )}

              <DropdownMenuItem
                onClick={() => setEditCollectionSharingModal(true)}
              >
                <i className="bi-globe" />
                {permissions === true
                  ? t("share_and_collaborate")
                  : t("view_team")}
              </DropdownMenuItem>

              {(permissions === true ||
                (permissions?.canCreate &&
                  permissions?.canUpdate &&
                  permissions?.canDelete)) && (
                <DropdownMenuItem onClick={() => setNewCollectionModal(true)}>
                  <i className="bi-folder-plus" />
                  {t("create_subcollection")}
                </DropdownMenuItem>
              )}

              <DropdownMenuSeparator />

              <DropdownMenuItem
                onClick={() => setDeleteCollectionModal(true)}
                className="text-error"
              >
                {permissions === true ? (
                  <>
                    <i className="bi-trash" />
                    {t("delete_collection")}
                  </>
                ) : (
                  <>
                    <i className="bi-box-arrow-left" />
                    {t("leave_collection")}
                  </>
                )}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}

      {activeCollection && (
        <div className="min-w-[15rem]">
          <div className="flex gap-1 justify-center sm:justify-end items-center w-fit">
            <div
              className="flex items-center px-1 py-1 rounded-full cursor-pointer hover:bg-base-content/20 transition-colors duration-200"
              onClick={() => setEditCollectionSharingModal(true)}
            >
              {collectionOwner.id && (
                <ProfilePhoto
                  src={collectionOwner.image || undefined}
                  name={collectionOwner.name}
                />
              )}
              {activeCollection.members
                .sort((a, b) => (a.userId as number) - (b.userId as number))
                .map((e, i) => {
                  return (
                    <ProfilePhoto
                      key={i}
                      src={e.user.image ? e.user.image : undefined}
                      name={e.user.name}
                      className="-ml-3"
                    />
                  );
                })
                .slice(0, 3)}
              {activeCollection.members.length - 3 > 0 && (
                <div className={`avatar drop-shadow-md placeholder -ml-3`}>
                  <div className="bg-base-100 text-neutral rounded-full w-8 h-8 ring-2 ring-neutral-content">
                    <span>+{activeCollection.members.length - 3}</span>
                  </div>
                </div>
              )}
            </div>

            <p className="text-neutral text-sm ml-2">
              {activeCollection.members.length > 0
                ? activeCollection.members.length === 1
                  ? t("by_author_and_other", {
                      author: collectionOwner.name,
                      count: activeCollection.members.length,
                    })
                  : t("by_author_and_others", {
                      author: collectionOwner.name,
                      count: activeCollection.members.length,
                    })
                : t("by_author", { author: collectionOwner.name })}
            </p>
          </div>
        </div>
      )}

      {activeCollection?.description && <p>{activeCollection.description}</p>}

      <Separator />

      {collections.some((e) => e.parentId === activeCollection?.id) && (
        <>
          <PageHeader
            icon="bi-folder"
            title={t("collections")}
            description={t(
              collections.filter((e) => e.parentId === activeCollection?.id)
                .length === 1
                ? "showing_count_result"
                : "showing_count_results",
              {
                count: collections.filter(
                  (e) => e.parentId === activeCollection?.id
                ).length,
              }
            )}
            className="scale-90 w-fit"
          />
          <div className="grid 2xl:grid-cols-4 xl:grid-cols-3 sm:grid-cols-2 grid-cols-1 gap-5">
            {collections
              .filter((e) => e.parentId === activeCollection?.id)
              .map((e) => (
                <CollectionCard key={e.id} collection={e} />
              ))}
          </div>
        </>
      )}

      <LinkListOptions
        t={t}
        viewMode={viewMode}
        setViewMode={setViewMode}
        sortBy={sortBy}
        setSortBy={setSortBy}
        editMode={
          permissions === true ||
          permissions?.canUpdate ||
          permissions?.canDelete
            ? editMode
            : undefined
        }
        setEditMode={
          permissions === true ||
          permissions?.canUpdate ||
          permissions?.canDelete
            ? setEditMode
            : undefined
        }
        links={links}
        allowCustomOrder
      >
        {collections.some((e) => e.parentId === activeCollection?.id) ? (
          <PageHeader
            icon={"bi-link-45deg"}
            title={t("links")}
            description={
              activeCollection?._count?.links === 1
                ? t("showing_count_result", {
                    count: activeCollection?._count?.links,
                  })
                : t("showing_count_results", {
                    count: activeCollection?._count?.links,
                  })
            }
            className="scale-90 w-fit"
          />
        ) : (
          <p>
            {activeCollection?._count?.links === 1
              ? t("showing_count_result", {
                  count: activeCollection?._count?.links,
                })
              : t("showing_count_results", {
                  count: activeCollection?._count?.links,
                })}
          </p>
        )}
      </LinkListOptions>

      <Links
        editMode={editMode}
        links={links}
        layout={viewMode}
        useData={data}
        reorderable={canReorder}
      />
      {!data.isLoading && links && !links[0] && <NoLinksFound />}
      {activeCollection && (
        <>
          {editCollectionModal && (
            <EditCollectionModal
              onClose={() => setEditCollectionModal(false)}
              activeCollection={activeCollection}
            />
          )}
          {editCollectionSharingModal && (
            <EditCollectionSharingModal
              onClose={() => setEditCollectionSharingModal(false)}
              activeCollection={activeCollection}
            />
          )}
          {newCollectionModal && (
            <NewCollectionModal
              onClose={() => setNewCollectionModal(false)}
              parent={activeCollection}
            />
          )}
          {deleteCollectionModal && (
            <DeleteCollectionModal
              onClose={() => setDeleteCollectionModal(false)}
              activeCollection={activeCollection}
            />
          )}
        </>
      )}

      {openAllWarning && (
        <ConfirmationModal
          toggleModal={() => setOpenAllWarning(false)}
          title={t("open_all_script_links_warning_title")}
          onConfirmed={() => openAllLinks()}
        >
          <p className="text-sm">
            {t("open_all_script_links_warning_desc", {
              count: links.filter(isUnverifiedScriptLink).length,
            })}
          </p>
        </ConfirmationModal>
      )}
    </div>
  );
};

Page.getLayout = function getLayout(page: ReactElement<any>) {
  return <MainLayout>{page}</MainLayout>;
};

export default Page;

export { getServerSideProps };
