import EventWorker from '../workers/events.worker?worker&inline';
import type {EventFileRequest} from '../workers/events.worker';
import type {ImportedResultsPayload} from '../../components/results/import';
import type {EventReport} from '../../components/results/report';

// Each file operation owns its worker. Cancellation also stops compression/validation in flight.
function processFile<T>(request: EventFileRequest, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new EventWorker({name: 'desk-events'});
    const close = () => {
      signal.removeEventListener('abort', cancel);
      worker.terminate();
    };
    const cancel = () => {
      close();
      reject(signal.reason);
    };
    signal.addEventListener('abort', cancel, {once: true});
    worker.onerror = (event) => {
      close();
      reject(Error(event.message));
    };
    worker.onmessageerror = () => {
      close();
      reject(Error('Event data unavailable / 事件数据传递失败'));
    };
    worker.onmessage = ({data}) => {
      close();
      if (data.error) reject(Error(data.error));
      else resolve(data.value);
    };
    try {
      worker.postMessage(request);
    } catch (error) {
      close();
      reject(error);
    }
  });
}

export function openEvents(file: File, signal: AbortSignal) {
  return processFile<ImportedResultsPayload>({type: 'import', file}, signal);
}

export async function saveEvents(report: EventReport, locale: string, signal: AbortSignal) {
  const file = await processFile<Blob>({type: 'export', report, locale}, signal);
  signal.throwIfAborted();
  const id = report.snapshot.id.replace(/[^a-z0-9_-]/gi, '_').slice(0, 96);
  const url = URL.createObjectURL(file);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = 'events-' + id + '-' + report.scope + '.html';
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return file.size;
}
