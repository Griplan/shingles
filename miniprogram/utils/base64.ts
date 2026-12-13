const BASE64="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function decodeBase64(value:string):Uint8Array {
  const bytes=new Uint8Array(Math.floor(value.length*3/4));
  let buffer=0,bits=0,offset=0;
  for(const char of value) {
    if(char==="=") break;
    const digit=BASE64.indexOf(char);
    if(digit<0) throw new RangeError("图谱坐标编码无效");
    buffer=(buffer<<6)|digit;bits+=6;
    if(bits>=8) {bits-=8;bytes[offset++]=(buffer>>bits)&255;}
  }
  return bytes.slice(0,offset);
}

