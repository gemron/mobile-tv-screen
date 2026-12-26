const fs=require('fs'),path=require('path'),os=require('os'),assert=require('assert/strict'),{execFileSync}=require('child_process');
const {Mp4Timeline,mp4NeedsAudioSync}=require('../src/services/mp4Timeline');
const directory=fs.mkdtempSync(path.join(os.tmpdir(),'MobileTV MP4 timeline '));
const run=(bin,args)=>execFileSync(bin,args,{windowsHide:true,timeout:30000,maxBuffer:4*1024*1024});
try{
 const source=path.join(directory,'source.mkv');run('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=160x90:rate=24:duration=8','-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=8','-c:v','libx264','-preset','ultrafast','-bf','3','-g','96','-c:a','eac3',source]);
 for(const start of [0,2.37]){
  const file=path.join(directory,'out-'+start+'.mp4');run('ffmpeg',['-v','error','-ss',String(start),'-i',source,'-c:v','copy','-c:a','aac','-ac','2','-movflags','frag_keyframe+empty_moov+delay_moov+default_base_moof','-frag_duration','1000000','-f','mp4',file]);
  const bytes=fs.readFileSync(file),timeline=new Mp4Timeline(),sizes=[1,3,7,64,511,4093];let at=0,part=0;
  while(at<bytes.length){const end=Math.min(bytes.length,at+sizes[part++%sizes.length]);timeline.write(bytes.subarray(at,end));at=end;}
  const probe=JSON.parse(run('ffprobe',['-v','error','-show_packets','-show_entries','packet=stream_index,pts_time,duration_time','-of','json',file]));
  const ranges=[0,1].map(index=>{const packets=probe.packets.filter(p=>p.stream_index===index&&Number.isFinite(Number(p.pts_time)));return [Math.max(0,Math.min(...packets.map(p=>Number(p.pts_time)))),Math.max(...packets.map(p=>Number(p.pts_time)+Number(p.duration_time||0)))];});
  const actual=timeline.ranges(),expected=[Math.max(ranges[0][0],ranges[1][0]),Math.min(ranges[0][1],ranges[1][1])];
  assert.ok(actual.length,JSON.stringify({start,disabled:timeline.disabled,tracks:[...timeline.tracks]}));
  // FFprobe serializes packet times to decimal microseconds. Older FFmpeg
  // versions can reach the intended 2 ms edit-list rounding boundary exactly;
  // include that boundary and one microsecond of serialization precision.
  const tolerance=.002+.000001;
  assert.ok(Math.abs(actual[0][0]-expected[0])<=tolerance,JSON.stringify({start,actual,expected}));assert.ok(Math.abs(actual.at(-1)[1]-expected[1])<=tolerance,JSON.stringify({start,actual,expected}));
  let firstMdatEnd=0;for(let offset=0;offset+8<bytes.length;){const size=bytes.readUInt32BE(offset);if(bytes.toString('ascii',offset+4,offset+8)==='mdat'){firstMdatEnd=offset+size;break;}offset+=size;}
  const partial=new Mp4Timeline();partial.write(bytes.subarray(0,firstMdatEnd-1));assert.equal(partial.ranges().length,0,'An unfinished media fragment never contributes playable seconds');partial.write(bytes.subarray(firstMdatEnd-1,firstMdatEnd));assert.ok(partial.ranges().length);
  if(start===0){
    let moof=0;for(let p=0;p+8<=bytes.length;p+=bytes.readUInt32BE(p))if(bytes.toString('ascii',p+4,p+8)==='moof'){moof=p;break;}
    const rolling=new Mp4Timeline();rolling.write(bytes.subarray(0,moof));
    for(let segment=0;segment<300;segment++){
      const fragment=Buffer.from(bytes.subarray(moof,firstMdatEnd));
      const shift=(from,to)=>{let id=0;for(let p=from;p+8<=to;){const size=fragment.readUInt32BE(p),kind=fragment.toString('ascii',p+4,p+8);assert.ok(size>=8);if(kind==='moof'||kind==='traf')shift(p+8,p+size);if(kind==='tfhd')id=fragment.readUInt32BE(p+12);if(kind==='tfdt'){const offset=segment*3*timeline.tracks.get(id).scale;if(fragment[p+8]===1)fragment.writeBigUInt64BE(fragment.readBigUInt64BE(p+12)+BigInt(offset),p+12);else fragment.writeUInt32BE(fragment.readUInt32BE(p+12)+offset,p+12);}p+=size;}};
      shift(0,fragment.length);rolling.write(fragment);
    }
    assert.ok(rolling.ranges().at(-1)[1]>890,'More than 256 timestamp discontinuities must retain new playable ranges rather than freezing the buffer at old timestamps');assert.ok([...rolling.tracks.values()].every(track=>track.ranges.length<=256));
    rolling.write(bytes.subarray(moof,firstMdatEnd));assert.ok(rolling.ranges().every(([a,b])=>b-a<2),'A late fragment with a backward timestamp cannot turn missing minutes into a fake contiguous buffer');
  }
 }
 const oversized=new Mp4Timeline(),header=Buffer.alloc(8);header.writeUInt32BE(4*1024*1024);header.write('moov',4);oversized.write(header);assert.equal(oversized.disabled,true);assert.deepEqual(oversized.ranges(),[]);
 const malformed=new Mp4Timeline();malformed.write(Buffer.from([0,0,0,2,109,111,111,102]));assert.equal(malformed.disabled,true);
 // Verify audio-clock gap detection on a >12 MiB moov (simulating a 4K 60fps MP4)
 // without reading the video track payload, plus small 3-20ms gaps and zero-mean jitter.
 const box=(type,body)=>{const hdr=Buffer.alloc(8);hdr.writeUInt32BE(8+body.length,0);hdr.write(type,4,'ascii');return Buffer.concat([hdr,body]);};
 const full=(type,ver,body)=>{const v=Buffer.alloc(4);v[0]=ver;return box(type,Buffer.concat([v,body]));};
 const makeStts=entries=>{const b=Buffer.alloc(4+entries.length*8);b.writeUInt32BE(entries.length,0);entries.forEach(([c,d],i)=>{b.writeUInt32BE(c,4+i*8);b.writeUInt32BE(d,8+i*8);});return full('stts',0,b);};
 const makeHdlr=type=>{const b=Buffer.alloc(20);b.write(type,4,'ascii');return full('hdlr',0,b);};
 const makeMdhd=scale=>{const b=Buffer.alloc(20);b.writeUInt32BE(scale,8);return full('mdhd',0,b);};
 const makeStsd=fmt=>{const entry=Buffer.alloc(16);entry.writeUInt32BE(16,0);entry.write(fmt,4,'ascii');const b=Buffer.alloc(4);b.writeUInt32BE(1,0);return full('stsd',0,Buffer.concat([b,entry]));};
 const makeLargeMp4=async(audioEntries)=>{
  const videoPad=Buffer.alloc(16*1024*1024);
  const videoTrak=box('trak',box('mdia',Buffer.concat([makeMdhd(90000),makeHdlr('vide'),box('minf',box('stbl',box('stsz',videoPad)))])));
  const audioTrak=box('trak',box('mdia',Buffer.concat([makeMdhd(48000),makeHdlr('soun'),box('minf',box('stbl',Buffer.concat([makeStsd('mp4a'),makeStts(audioEntries)])))])));
  const moov=box('moov',Buffer.concat([box('mvhd',Buffer.alloc(100)),videoTrak,audioTrak]));
  const ftyp=box('ftyp',Buffer.from('isom\0\0\0\0isom'));
  const file=Buffer.concat([ftyp,moov]);
  let bytesRead=0,reqs=0;
  const result=await mp4NeedsAudioSync(async(start,len)=>{reqs++;const buf=file.subarray(start,Math.min(file.length,start+len));bytesRead+=buf.length;return{buffer:buf,total:file.length};});
  return {result,bytesRead,reqs};
 };
 // Real-world 4K 60fps pattern: ~1% tiny 10ms gaps (+0.1% drift rate, >= 0.15s) inside a 16+ MiB moov.
 const microGaps=[];for(let i=0;i<30;i++)microGaps.push([450,1024],[1,1504]);
 const smallGapRun=makeLargeMp4(microGaps);
 // Zero-mean oscillating jitter (+10ms / -10ms) must not trigger remux.
 const jitter=[];for(let i=0;i<30;i++)jitter.push([450,1024],[1,1504],[1,544]);
 // Single-digit-rate sparse drift (< 0.03%) must not trigger remux.
 const sparseDrift=[[50000,1024],[1,1504],[50000,1024],[1,1504],[50000,1024],[1,1504],[50000,1024],[1,1504],[50000,1024],[1,1504]];
 (async()=>{
  const a=await smallGapRun;assert.equal(a.result,true,'Large moov (>12 MiB) with recurring 10ms AAC gaps must enable audio sync');assert.ok(a.bytesRead<4096,'Box-walking skips video stbl without downloading the 16 MiB moov');
  const b=await makeLargeMp4(jitter);assert.equal(b.result,false,'Zero-mean oscillating audio durations must not trigger audio sync');
  const c=await makeLargeMp4(sparseDrift);assert.equal(c.result,false,'Negligible drift rate must not trigger audio sync');
  console.log('PASS: complete-fragment A/V ranges match FFprobe with B-frames/edit lists and non-keyframe seeks; partial payloads, split headers, oversized metadata and large-moov AAC micro-gap detection stay safe');
 })().catch(err=>{console.error(err);process.exitCode=1;}).finally(()=>{const target=fs.realpathSync(directory);assert.equal(path.dirname(target).toLowerCase(),fs.realpathSync(os.tmpdir()).toLowerCase());assert.ok(path.basename(target).startsWith('MobileTV MP4 timeline '));fs.rmSync(target,{recursive:true,force:true});});
}catch(err){const target=fs.realpathSync(directory);assert.equal(path.dirname(target).toLowerCase(),fs.realpathSync(os.tmpdir()).toLowerCase());assert.ok(path.basename(target).startsWith('MobileTV MP4 timeline '));fs.rmSync(target,{recursive:true,force:true});throw err;}
