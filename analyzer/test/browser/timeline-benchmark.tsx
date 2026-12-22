import React, {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {Timeline} from '../../webui/Timeline';
import '../../webui/workbench.css';
import type {MotionEvent, Recording} from '../../../components/contracts/types';
const duration = 10 * 60 * 60;
const recording = {id: 'bench', info: {duration, wall: 0}} as Recording;
const events: MotionEvent[] = Array.from({length: 50000}, (_, i) => {
  const number = (i % 5) + 1,
    start = (i / 50000) * duration;
  return {
    id: String(i),
    fileId: 'bench',
    fileName: 'sample',
    roiId: String(number),
    roiName: 'R' + number,
    number,
    start,
    end: Math.min(duration, start + (i % 9 === 0 ? 18 : 1.4)),
    targets: [],
  };
});
function Bench() {
  const [value, setValue] = useState(15112);
  return (
    <main className="workbench" data-duration={duration} style={{padding: 30}}>
      <Timeline
        record={recording}
        time={value}
        events={events}
        onSeek={setValue}
        onEvent={(e) => {
          setValue(e.start);
          document.body.dataset.hit = e.id;
        }}
      />
    </main>
  );
}
createRoot(document.getElementById('chart')!).render(<Bench />);
