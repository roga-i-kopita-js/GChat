import { type AdminUserDto, type ApiResult, BackendApi } from '@gchat/backend-api';

const api = new BackendApi({
  baseUrl: '/api',
  getAccessToken: async (): Promise<string> => 'token',
});

api.adminListUsers();
api.adminListUsers({ query: { q: 'ivan' } });
api.callsHistoryList();
api.callsHistoryList({ query: { filter: 'missed', limit: 30, cursor: 'opaque' } });
api.callsHistoryGet({ path: { call_id: 'id' } });
// @ts-expect-error history filter is an enum
api.callsHistoryList({ query: { filter: 'incoming' } });
// @ts-expect-error history call_id is required
api.callsHistoryGet({});
api.healthcheckHealth({ signal: new AbortController().signal });
const logout: Promise<ApiResult<undefined>> = api.authLogout({ body: { refresh_token: 'token' } });

void logout;
const nullable: AdminUserDto['disabled_at'] = null;

void nullable;
// @ts-expect-error body is required
api.authLogin();
// @ts-expect-error path is required
api.adminGetUser({});
// @ts-expect-error unknown query fields
api.adminListUsers({ query: { search: 'invalid' } });
// @ts-expect-error no query section for this operation
api.groupsList({ query: {} });
// @ts-expect-error URL is controlled by the operation
api.healthcheckHealth({ url: '/different' });
// @ts-expect-error required baseUrl
new BackendApi({});

api.dialogsSendMessage({
  path: { dialog_id: 'id' },
  body: { client_message_id: 'id', content: { kind: 'text', text: 'legacy' } },
});
api.dialogsSendMessage({
  path: { dialog_id: 'id' },
  multipart: {
    message: { client_message_id: 'id', parts: [{ kind: 'attachment', index: 0 }] },
    files: [new Blob(['bytes'])],
  },
});
const binary: Promise<ApiResult<Blob>> = api.dialogsAttachmentDownload({
  path: { dialog_id: 'id', message_id: 'id', attachment_id: 'id' },
  headers: { Range: 'bytes=0-2' },
});

void binary;
// @ts-expect-error body and multipart cannot be provided together
api.dialogsSendMessage({
  path: { dialog_id: 'id' },
  body: { client_message_id: 'id' },
  multipart: { message: { client_message_id: 'id' }, files: [] },
});
api.dialogsSendMessage({
  path: { dialog_id: 'id' },
  // @ts-expect-error multipart file must be a Blob
  multipart: { message: { client_message_id: 'id' }, files: ['bytes'] },
});
