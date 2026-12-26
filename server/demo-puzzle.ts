import {randomInt} from 'node:crypto'
import {crc32,deflateSync} from 'node:zlib'

// Rasterize on the server. The cutout coordinates must never be part of SVG or client metadata.
const width=320,height=128,pieceWidth=52
function word(value:number){
  const b=Buffer.alloc(4)
  b.writeUInt32BE(value)
  return b
}
function chunk(name:string,bytes:Buffer){
  const data=Buffer.concat([Buffer.from(name),bytes])
  return Buffer.concat([word(bytes.length),data,word(crc32(data))])
}
function png(w:number,pixels:Buffer){
  const header=Buffer.concat([word(w),word(height),Buffer.from([8,6,0,0,0])])
  const data=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(pixels,{level:2})),chunk('IEND',Buffer.alloc(0))])
  return 'data:image/png;base64,'+data.toString('base64')
}
export function puzzle(){
  const offset=randomInt(65,width-pieceWidth-5),top=randomInt(6,height-58)
  const sky=Buffer.alloc((width*4+1)*height),piece=Buffer.alloc((pieceWidth*4+1)*height)
  const moon=randomInt(30,290),horizon=randomInt(26,51),phase=randomInt(0,300)
  const flip=randomInt(2)
  function inside(u:number,v:number){
    const x=flip?51-u:u
    const box=x>=6&&x<=45&&v>=6&&v<=45
    return (box||(x-26)**2+(v-6)**2<=36||(x-45)**2+(v-25)**2<=36)
      &&(x-6)**2+(v-26)**2>36&&(x-26)**2+(v-45)**2>36
  }
  for(let x=0;x<width;x++){
    const ridges=[0,1,2].map(i=>68+i*20+13*Math.sin((x+phase)/(21+i*6))+7*Math.sin((x+phase*i)/11)+2*Math.sin(x/3))
    for(let y=0;y<height;y++){
      const i=y*(width*4+1)+1+x*4
      const u=x-offset,v=y-top
      const cut=u>=0&&u<pieceWidth&&v>=0&&v<52&&inside(u,v)
      const t=Math.min(y/84,1)
      let r=45+196*t,g=87+117*t,b=153+18*t
      if((x-moon)**2+(y-horizon)**2<=15**2){r=255;g=244;b=199}
      for(let n=0;n<3;n++)if(y>ridges[n]){
        r=104-36*n;g=125-26*n;b=172-30*n
      }
      const noise=Math.floor(Math.random()*10)-5
      if(cut){
        const j=y*(pieceWidth*4+1)+1+u*4
        const edge=!inside(u-1,v)||!inside(u+1,v)||!inside(u,v+1)||!inside(u,v-1)
        piece[j]=edge?255:r+noise;piece[j+1]=edge?255:g+noise;piece[j+2]=edge?255:b+noise;piece[j+3]=255
        r=9+r*0.24;g=10+g*0.24;b=28+b*0.24
      }
      sky[i]=Math.min(255,r+noise);sky[i+1]=g+noise;sky[i+2]=b+noise;sky[i+3]=255
    }
  }
  return {offset,background:png(width,sky),piece:png(pieceWidth,piece)}
}
