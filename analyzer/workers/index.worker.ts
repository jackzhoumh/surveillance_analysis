import {scan} from '../../media/indexing/scan';
self.onmessage = ({data}) => {
  scan(data.file, (msg, transfer = []) => self.postMessage(msg, {transfer})).catch((e) =>
    self.postMessage({type: 'error', message: String(e.message ?? e)}),
  );
};
