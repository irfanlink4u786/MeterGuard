import { useEffect, useState } from 'react';

// Never decode three large camera files at once. Thumbnails are independent of the upload.
let queue:Promise<unknown>=Promise.resolve();
async function makeThumbnail(file:File):Promise<Blob>{
  const bitmap=await createImageBitmap(file,{resizeWidth:320,resizeQuality:'low',imageOrientation:'from-image'});
  const canvas=document.createElement('canvas');
  try{
    const scale=Math.min(1,320/Math.max(bitmap.width,bitmap.height));
    canvas.width=Math.max(1,Math.round(bitmap.width*scale));canvas.height=Math.max(1,Math.round(bitmap.height*scale));
    canvas.getContext('2d')!.drawImage(bitmap,0,0,canvas.width,canvas.height);
    bitmap.close();
    return await new Promise<Blob>((resolve,reject)=>canvas.toBlob(blob=>blob?resolve(blob):reject(Error('Thumbnail unavailable')),'image/jpeg',0.72));
  }finally{bitmap.close();canvas.width=0;canvas.height=0;}
}
export default function EvidenceThumbnail({file,label}:{file:File;label:string}){
  const [url,setUrl]=useState(''),[failed,setFailed]=useState(false);
  useEffect(()=>{
    let active=true,local='';setUrl('');setFailed(false);
    const job=queue.catch(()=>{}).then(async()=>{
      if(!active)return;
      const blob=await makeThumbnail(file);
      if(!active)return;
      local=URL.createObjectURL(blob);setUrl(local);
    }).catch(()=>{if(active)setFailed(true);});
    queue=job;
    return()=>{active=false;if(local)URL.revokeObjectURL(local);};
  },[file]);
  return url&&!failed?<img src={url} alt={label+' photo preview'} className="rf-lcd" style={{width:'100%',height:105,objectFit:'contain'}} onError={()=>setFailed(true)}/>:<small className="rf-note">{failed?'Preview unavailable — original photo retained.':'Preparing preview…'}</small>;
}
