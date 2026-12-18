"use client";
import {useState} from "react";
import {Button,Modal,Notice,Field,Textarea} from "../components/ui";
import QualityConfirm,{type QualityPrompt} from "./QualityConfirm";
import {isDeliveryProblem,type WorkflowMail} from "@/lib/email-workflow";

export default function ProblemMailActions({mail,onChanged,allowDelete=false}:{mail:WorkflowMail&{id:string;subject:string};onChanged:()=>void;allowDelete?:boolean}){
  const [revision,setRevision]=useState(mail.deliveryRevision||0);
  const [action,setAction]=useState<"retry"|"mark-sent"|"delete"|null>(null);
  const [note,setNote]=useState(""),[confirmed,setConfirmed]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const [quality,setQuality]=useState<{prompt:QualityPrompt;body:Record<string,unknown>}|null>(null);
  const problem=isDeliveryProblem(mail)&&!mail.deletedAt;
  function open(next:typeof action){setRevision(mail.deliveryRevision||0);setAction(next);setNote("");setConfirmed(false);setError("");}
  async function submit(body:Record<string,unknown>){
    setBusy(true);setError("");
    try{
      const response=await fetch("/api/emails",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
      const result=await response.json();
      if(response.status===422&&result.needsConfirm){setQuality({prompt:{error:result.error,score:result.score,issues:result.issues||[]},body});return;}
      if(!response.ok){setQuality(null);setError(result.error||"处理失败，请刷新后重试");return;}
      setAction(null);setQuality(null);onChanged();
    }catch{setError("网络异常，操作未确认完成，请刷新核对");}finally{setBusy(false);}
  }
  const title=action==="mark-sent"?"核对后标记成功":action==="retry"?"确认未发送后重新排队":mail.status==="cancelled"?"删除这封已取消的邮件":"删除草稿";
  return <>
    {problem&&<>
      <Button size="xs" variant="subtle" onClick={()=>open("mark-sent")}>核对后标记成功</Button>
      <Button size="xs" variant="subtle" onClick={()=>open("retry")}>确认未发送后重新排队</Button>
    </>}
    {allowDelete&&!mail.deletedAt&&["draft","blocked","unknown","cancelled"].includes(mail.status)&&<Button size="xs" variant="ghost" className="text-red-600" onClick={()=>open("delete")}>{mail.status==="cancelled"?"删除这封":"删除草稿"}</Button>}
    <Modal open={!!action&&!quality} onClose={()=>!busy&&setAction(null)} title={title} description={mail.subject} footer={<>
      <Button disabled={busy} onClick={()=>setAction(null)}>取消</Button>
      <Button variant="primary" loading={busy} disabled={!confirmed||(action!=="delete"&&!note.trim())} onClick={()=>void submit({action,id:mail.id,revision,reviewNote:note.trim(),confirm:true,localTime:true})}>{title}</Button>
    </>}>
      <div className="space-y-3">
        <Notice tone="warning">{action==="delete"?"删除后从邮件列表隐藏并停止后续处理，历史发送和核对记录仍保留。":action==="mark-sent"?"请先核对邮箱服务商的投递记录。这项操作只补记发送成功，不会再发一封邮件。":"请先确认这封邮件没有发送。重新排队仍须通过邮箱、内容和签名检查，并按当地工作窗口与发送间隔安排。"}</Notice>
        {mail.error&&<p className="text-sm text-amber-700">问题原因：{mail.error}</p>}
        {action!=="delete"&&<Field label="核对依据" hint="填写查阅的投递记录及核对结论"><Textarea value={note} maxLength={1000} onChange={e=>setNote(e.target.value)} rows={3}/></Field>}
        <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)} className="mt-1"/>
          <span>{action==="delete"?"确认删除这封草稿":action==="mark-sent"?"我已核对发送记录，确认这封已经发送":"我已核对发送记录，确认这封没有发送"}</span>
        </label>
        {error&&<Notice tone="warning">{error}</Notice>}
      </div>
    </Modal>
    <QualityConfirm prompt={quality?.prompt||null} busy={busy} onCancel={()=>setQuality(null)} onConfirm={()=>{if(quality)void submit({...quality.body,overrideQuality:true});}}/>
  </>;
}
