import {
  GetMetadataByHeadCidQuery,
  GetMetadataByHeadCidWithOwnershipQuery,
} from 'gql/graphql';
import {
  ObjectInformation,
  ObjectUploadState,
  OwnerRole,
  objectStatus,
} from '@auto-drive/models';

// The same rule as the backend's getUploadStatus: no last block until nothing
// more will be published (every node published, or every node archived).
const toUploadState = (
  metadata: GetMetadataByHeadCidQuery['metadata'][number],
): ObjectUploadState => {
  const uploadedNodes = metadata.publishedNodes?.aggregate?.count ?? 0;
  const totalNodes = metadata.totalNodes?.aggregate?.count ?? 0;
  const archivedNodes = metadata.archivedNodes?.aggregate?.count ?? 0;
  const isPublishSettled =
    uploadedNodes === totalNodes || archivedNodes === totalNodes;

  return {
    uploadedNodes,
    totalNodes,
    archivedNodes,
    minimumBlockDepth:
      metadata.minimumBlockDepth?.[0]?.block_published_on ?? null,
    maximumBlockDepth: isPublishSettled
      ? (metadata.maximumBlockDepth?.[0]?.block_published_on ?? null)
      : null,
  };
};

export const mapObjectInformationFromQueryResult = (
  result: GetMetadataByHeadCidQuery,
): ObjectInformation => {
  const metadata = result.metadata.at(0);
  if (!metadata) {
    throw new Error('Metadata not found');
  }

  const uploadState = toUploadState(metadata);

  return {
    cid: metadata.head_cid,
    metadata: metadata.metadata,
    createdAt: metadata.created_at,
    status: objectStatus(uploadState),
    uploadState,
    tags: metadata.tags ?? [],
    owners: [],
    publishedObjectId: null,
  };
};

export const mapObjectInformationFromQueryResultWithOwnership = (
  result: GetMetadataByHeadCidWithOwnershipQuery,
): ObjectInformation => {
  const metadata = result.metadata.at(0);
  if (!metadata) {
    throw new Error('Metadata not found');
  }

  const uploadState = toUploadState(metadata);

  return {
    cid: metadata.head_cid,
    metadata: metadata.metadata,
    createdAt: metadata.created_at,
    status: objectStatus(uploadState),
    uploadState,
    tags: metadata.tags ?? [],
    owners: metadata.object_ownership?.map((owner) => ({
      role: owner.is_admin ? OwnerRole.ADMIN : OwnerRole.VIEWER,
      oauthProvider: owner.oauth_provider ?? '',
      oauthUserId: owner.oauth_user_id ?? '',
    })),
    publishedObjectId: null,
  };
};
