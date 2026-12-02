//! 打印任务持久登记；网络结果不明时保留记录，禁止同一请求自动重发。
use crate::printer::PrinterConfig;
use serde::{Deserialize,Serialize};
use std::{io::Write,path::Path};
#[derive(Serialize,Deserialize)]
#[serde(rename_all="camelCase",deny_unknown_fields)]
pub struct JobRecord { pub ticket:String,pub config:PrinterConfig,pub digest:String,pub job_id:Option<i32>,pub state:String }
pub fn read(path:&Path)->Result<JobRecord,String> {
    let bytes=std::fs::read(path).map_err(|_|"读取打印记录失败")?;
    if bytes.len()>8192 {return Err("打印记录无效".into());}
    serde_json::from_slice(&bytes).map_err(|_|"打印记录无效".into())
}
pub fn reserve(path:&Path,job:&JobRecord)->Result<(),String> {
    std::fs::create_dir_all(path.parent().ok_or("打印记录路径无效")?).map_err(|_|"打印记录存储不可用")?;
    let mut file=std::fs::OpenOptions::new().write(true).create_new(true).open(path).map_err(|_|"打印请求已登记或无法保存，请先检查打印机")?;
    file.write_all(&serde_json::to_vec(job).map_err(|_|"打印记录无效")?).and_then(|_|file.sync_all()).map_err(|_|"无法可靠保存打印记录，尚未提交任务".into())
}
pub fn update(path:&Path,job:&JobRecord)->Result<(),String> {
    let bytes=serde_json::to_vec(job).map_err(|_|"打印记录无效")?;
    let temporary=path.with_extension("json.pending");
    std::fs::write(&temporary,bytes).map_err(|_|"保存打印确认失败")?;
    std::fs::rename(temporary,path).map_err(|_|"保存打印确认失败".into())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preserves_uncertain_submission_across_reopening_and_refuses_second_reservation() {
        let manifest=std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let root=manifest.ancestors().find(|p|p.join("package.json").is_file()).unwrap();
        let directory=root.join("tmp/printer-job-tests").join(format!("{}-{}",std::process::id(),std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let path=directory.join("print-test.json");
        let mut job=JobRecord{ticket:"print-test".into(),config:PrinterConfig{name:"大厅".into(),uri:"ipp://photo.local/ipp/print".into()},digest:"photo-sha256".into(),job_id:None,state:"unknown".into()};
        reserve(&path,&job).unwrap();drop(job);
        job=read(&path).unwrap();assert_eq!(job.state,"unknown");assert_eq!(job.job_id,None);
        assert!(reserve(&path,&job).is_err());
        job.job_id=Some(42);job.state="submitted".into();update(&path,&job).unwrap();
        let reopened=read(&path).unwrap();assert_eq!(reopened.job_id,Some(42));assert_eq!(reopened.digest,"photo-sha256");
        assert!(reserve(&path,&reopened).is_err());std::fs::remove_dir_all(directory).unwrap();
    }
}
