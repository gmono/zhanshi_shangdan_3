//! iOS 原生 IPP 照片任务：读取实际介质与边距，校验后提交横版 PDF，不替换为 A4。
use super::{printer::{PrinterConfig}, printer_ipp::{self as ipp, Attribute as A, Value, find}};
#[derive(Clone, Debug)]
struct Paper { x: i32, y: i32, margins: [i32;4] }
fn papers(attributes: &[A]) -> Vec<Paper> {
    let mut papers = Vec::new();
    for value in attributes.iter().filter(|v| matches!(v.name.as_str(), "media-col-ready" | "media-col-database" | "media-col-default")) {
        let Some(members) = value.members() else { continue; };
        let Some(size) = find(members,"media-size").and_then(A::members) else { continue; };
        let (Some(x),Some(y)) = (find(size,"x-dimension").and_then(A::int),find(size,"y-dimension").and_then(A::int)) else { continue; };
        if (x,y) != (15240,20320) && (x,y) != (20320,15240) { continue; }
        let values: Option<Vec<i32>> = ["media-left-margin","media-right-margin","media-top-margin","media-bottom-margin"].iter().map(|name| find(members,name).and_then(A::int)).collect();
        let Some(margins) = values else { continue; };
        if margins.iter().any(|v| !(0..=3000).contains(v)) { continue; }
        papers.push(Paper { x,y,margins:margins.try_into().unwrap() });
    }
    papers.sort_by_key(|p| *p.margins.iter().max().unwrap()); papers
}
fn supports(attributes: &[A], name: &str, value: &str) -> bool { attributes.iter().any(|v| v.name == name && v.string() == Some(value)) }
fn supported_operation(attributes: &[A], operation: i32) -> bool { attributes.iter().any(|v| v.name == "operations-supported" && v.int() == Some(operation)) }
fn validate_jpeg(bytes: &[u8]) -> Result<(), String> {
    let error = || "只能打印当前合成的横版 2400×1800、300 DPI JPEG 照片".to_string();
    if bytes.len() > 8*1024*1024 || !bytes.starts_with(&[255,216]) || !bytes.ends_with(&[255,217]) { return Err(error()); }
    let mut offset = 2; let mut density = false; let mut dimensions = false;
    while offset + 4 <= bytes.len() {
        if bytes[offset] != 255 { return Err(error()); }
        while bytes.get(offset) == Some(&255) { offset += 1; }
        let marker = *bytes.get(offset).ok_or_else(error)?; offset += 1;
        if marker == 0xda { break; }
        let length_bytes = bytes.get(offset..offset+2).ok_or_else(error)?;
        let length = u16::from_be_bytes([length_bytes[0],length_bytes[1]]) as usize;
        if length < 2 { return Err(error()); }
        let segment = bytes.get(offset+2..offset+length).ok_or_else(error)?;
        if marker == 0xe0 && segment.starts_with(b"JFIF\0") && segment.len() >= 12 { density = segment[7] == 1 && segment[8..12] == [1,44,1,44]; }
        if matches!(marker,0xc0|0xc2) && segment.len() >= 6 { dimensions = segment[..6] == [8,7,8,9,96,3]; }
        offset += length;
    }
    if density && dimensions { Ok(()) } else { Err(error()) }
}
fn pdf(jpeg: &[u8], paper: &Paper) -> Vec<u8> {
    // 使用实际边距的最大值作四边留白，旋转介质后也不会越出可打印区域。
    let margin = *paper.margins.iter().max().unwrap() as f64 * 72.0 / 2540.0;
    let scale = ((576.0-2.0*margin)/2400.0).min((432.0-2.0*margin)/1800.0);
    let (width,height) = (2400.0*scale,1800.0*scale);
    let content = format!("q {width:.6} 0 0 {height:.6} {:.6} {:.6} cm /Photo Do Q\n", (576.0-width)/2.0,(432.0-height)/2.0);
    let mut data = b"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n".to_vec(); let mut offsets = vec![0];
    let mut object = |id:usize, body:&[u8]| { offsets.push(data.len()); data.extend_from_slice(format!("{id} 0 obj\n").as_bytes()); data.extend_from_slice(body); data.extend_from_slice(b"\nendobj\n"); };
    object(1,b"<< /Type /Catalog /Pages 2 0 R >>");
    object(2,b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    object(3,b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 576 432] /Resources << /XObject << /Photo 4 0 R >> >> /Contents 5 0 R >>");
    let mut image = format!("<< /Type /XObject /Subtype /Image /Width 2400 /Height 1800 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length {} >>\nstream\n", jpeg.len()).into_bytes();
    image.extend_from_slice(jpeg); image.extend_from_slice(b"\nendstream"); object(4,&image);
    object(5,format!("<< /Length {} >>\nstream\n{content}endstream", content.len()).as_bytes());
    let start = data.len(); data.extend_from_slice(b"xref\n0 6\n0000000000 65535 f \n");
    for offset in offsets.iter().skip(1) { data.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes()); }
    data.extend_from_slice(format!("trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n{start}\n%%EOF\n").as_bytes()); data
}
pub async fn prepare(config: &PrinterConfig, jpeg: &[u8]) -> Result<Vec<u8>, String> {
    validate_jpeg(jpeg)?;
    let names = ["document-format-supported","media-col-database","media-col-ready","media-col-default","printer-resolution-supported","operations-supported","orientation-requested-supported","sides-supported","print-color-mode-supported","print-quality-supported"];
    let requested: Vec<_> = names.iter().enumerate().map(|(i,v)| A::text(if i==0 {"requested-attributes"} else {""},0x44,v)).collect();
    let attributes = ipp::exchange(&config.uri, ipp::request(11,&config.uri,&requested,&[])).await?;
    if !supports(&attributes,"document-format-supported","application/pdf") { return Err("此打印机没有公布 PDF 打印支持，无法保证横版照片正确输出".into()); }
    if ![2,4,9].iter().all(|op| supported_operation(&attributes,*op)) { return Err("此打印机不支持照片任务校验、提交或状态查询".into()); }
    let resolution = attributes.iter().any(|a| a.name == "printer-resolution-supported" && a.tag == 0x32 && matches!(&a.value,Value::Bytes(v) if v.as_slice()==[0,0,1,44,0,0,1,44,3]));
    if !resolution { return Err("打印机未公布 300×300 DPI 打印支持".into()); }
    if !attributes.iter().any(|a| a.name=="orientation-requested-supported" && a.int()==Some(4)) { return Err("打印机未公布横版打印支持".into()); }
    let paper = papers(&attributes).into_iter().next().ok_or("打印机未提供可核对的 8×6 英寸纸张及四边边距，请检查介质配置")?;
    let mut members = vec![A::collection("media-size",vec![A::integer("x-dimension",paper.x),A::integer("y-dimension",paper.y)])];
    for (name,margin) in ["media-left-margin","media-right-margin","media-top-margin","media-bottom-margin"].iter().zip(paper.margins) { members.push(A::integer(name,margin)); }
    let mut job = vec![A::collection("media-col",members),A::integer("copies",1),A::bytes("orientation-requested",0x23,&4_i32.to_be_bytes()),A::bytes("printer-resolution",0x32,&[0,0,1,44,0,0,1,44,3])];
    if supports(&attributes,"sides-supported","one-sided") { job.push(A::text("sides",0x44,"one-sided")); }
    if !supports(&attributes,"print-color-mode-supported","color") { return Err("打印机未公布彩色照片打印支持".into()); }
    job.push(A::text("print-color-mode",0x44,"color"));
    if attributes.iter().any(|a| a.name=="print-quality-supported" && a.int()==Some(5)) { job.push(A::bytes("print-quality",0x23,&5_i32.to_be_bytes())); }
    let operation = vec![A::bytes("ipp-attribute-fidelity",0x22,&[1]),A::text("document-format",0x49,"application/pdf"),A::text("job-name",0x42,"展厅照片 8×6")];
    ipp::exchange(&config.uri,ipp::request(4,&config.uri,&operation,&job)).await?;
    let mut request = ipp::request(2,&config.uri,&operation,&job); request.extend_from_slice(&pdf(jpeg,&paper)); Ok(request)
}
pub async fn submit(uri: &str, body: Vec<u8>) -> Result<i32, String> {
    let values = ipp::exchange(uri,body).await?;
    find(&values,"job-id").and_then(A::int).filter(|id| *id>0).ok_or_else(|| "打印机未返回任务编号，请先检查是否已打印，避免重复提交".into())
}
pub async fn status(uri: &str, id: i32) -> Result<(&'static str,&'static str),String> {
    let values = ipp::exchange(uri,ipp::request(9,uri,&[A::integer("job-id",id),A::text("requested-attributes",0x44,"job-state")],&[])).await?;
    Ok(match find(&values,"job-state").and_then(A::int) {
        Some(3|4) => ("submitted","任务已提交，等待打印机处理"), Some(5|6) => ("processing","打印机正在处理任务"),
        Some(7) => ("canceled","打印任务已取消"),Some(8)=>("failed","打印任务已中止，请检查打印机"),
        Some(9)=>("completed","打印机报告任务完成，请检查实际出纸"),_=>("unknown","未确认任务状态，请检查打印机后再决定是否重打"),
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn refuses_a4_and_unknown_margins() {
        let collection=|x,y,margin| A::collection("media-col-database",vec![A::collection("media-size",vec![A::integer("x-dimension",x),A::integer("y-dimension",y)]),A::integer("media-left-margin",margin),A::integer("media-right-margin",margin),A::integer("media-top-margin",margin),A::integer("media-bottom-margin",margin)]);
        assert!(papers(&[collection(21000,29700,0)]).is_empty());
        assert_eq!(papers(&[collection(15240,20320,350)])[0].margins,[350;4]);
        assert!(papers(&[collection(15240,20320,-1)]).is_empty());
        assert!(validate_jpeg(b"not a final photo").is_err());
    }
    #[tokio::test]
    #[ignore="需要本地 CUPS IPP 测试打印机和合成测试 JPEG"]
    async fn prints_real_landscape_pdf_and_queries_job() {
        let config=PrinterConfig{name:"照片验收".into(),uri:std::env::var("PRINTER_TEST_IPP_URI").unwrap()};
        let jpeg=std::fs::read(std::env::var("PRINTER_TEST_JPEG").unwrap()).unwrap();
        let body=prepare(&config,&jpeg).await.unwrap(); let id=submit(&config.uri,body).await.unwrap();
        for _ in 0..30 { let (state,message)=status(&config.uri,id).await.unwrap(); println!("{state}: {message}"); if state=="completed" {return;} assert!(!["failed","canceled"].contains(&state)); tokio::time::sleep(std::time::Duration::from_millis(300)).await; }
        panic!("虚拟打印任务未完成");
    }
}
