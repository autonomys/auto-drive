/* eslint-disable camelcase */
import {
  print,
  type DocumentNode,
  type FieldNode,
  type OperationDefinitionNode,
} from 'graphql';
import {
  GetMetadataByHeadCidDocument,
  GetMetadataByHeadCidWithOwnershipDocument,
} from 'gql/graphql';

const metadataArguments = (document: DocumentNode) => {
  const [operation] = document.definitions as OperationDefinitionNode[];
  const [metadata] = operation.selectionSet.selections as FieldNode[];
  return Object.fromEntries(
    (metadata.arguments ?? []).map((argument) => [
      argument.name.value,
      print(argument.value),
    ]),
  );
};

describe.each([
  { query: 'GetMetadataByHeadCID', document: GetMetadataByHeadCidDocument },
  {
    query: 'GetMetadataByHeadCIDWithOwnership',
    document: GetMetadataByHeadCidWithOwnershipDocument,
  },
])('$query', ({ document }) => {
  it('asks for one object with exactly the given CID, oldest row first', () => {
    expect(metadataArguments(document)).toEqual({
      where: '{head_cid: {_eq: $headCid}, is_removed: {_eq: false}}',
      order_by: '[{created_at: asc}, {root_cid: asc}]',
      limit: '1',
    });
  });
});
