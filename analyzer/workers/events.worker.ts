import {importResultsFile} from '../../components/results/import';
import {
  createReport,
  type EventReport,
  type ReportTemplates,
} from '../../components/results/report';

declare const __REPORT_TEMPLATES__: ReportTemplates;
export type EventFileRequest =
  {type: 'export'; report: EventReport; locale: string} | {type: 'import'; file: File};

self.onmessage = async ({data}: MessageEvent<EventFileRequest>) => {
  try {
    const value =
      data.type === 'export'
        ? await createReport(data.report, __REPORT_TEMPLATES__, data.locale)
        : await importResultsFile(data.file);
    self.postMessage({value});
  } catch (error) {
    self.postMessage({error: String((error as Error).message ?? error)});
  }
};
