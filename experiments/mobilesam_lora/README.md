# MobileSAM LoRA v0.1

从仓库根目录运行。患者图片、掩码、切分清单和质检图只在本地忽略目录和指定的实验服务器留存。任何对比图都按临床图片管理。模型是一次框提示分割实验，输出指标用于内部工程验证。

## 运行

```sh
PYTHONDONTWRITEBYTECODE=1 TORCH_FORCE_WEIGHTS_ONLY_LOAD=1 \
  tools/annotation_workspace/.venv/bin/python experiments/mobilesam_lora/smoke_synthetic.py
bash experiments/mobilesam_lora/submit_lab.sh /绝对路径/到/远端CUDA环境/bin/python smoke
# 冒烟通过后
bash experiments/mobilesam_lora/submit_lab.sh /绝对路径/到/远端CUDA环境/bin/python v01
```

先使用离线工作区的导出脚本生成最新 Mask 和切分。提交脚本重新质检，经 rsync 白名单同步脱敏图像、Mask、切分清单、模型与训练代码，核对 SHA-256。Slurm 登录节点不提供 GPU，提交作业后由 `gpu` 分区分配 RTX 4090。复用远端 CUDA Python 的 torch、torchvision、Pillow、NumPy 和 OpenCV，timm 及其小型依赖安装到工作目录，避免影响其他实验。计算节点先验证 CUDA 张量运算，再执行一轮训练。冒烟及权重验证通过后，`v01` 提交最多 60 个 epoch，训练后自动评估。已有 `runs/v01` 时会停止，避免覆盖。

训练采用 rank 4、alpha 8、dropout 0.05 的 20 个 TinyViT 注意力线性层 LoRA，图像主干和提示编码器冻结，掩码解码器参与训练。以验证集逐图平均 Dice 保存最佳模型，15 个 epoch 未提升则早停。测试集不会用于挑选权重。验证和测试使用固定的模拟全病灶框，两模型共享同一张图和同一个框。报告给出原分数、微调分数及绝对差；合成冒烟分数不作为临床结果。

## 查看、拉回和换权重

以下命令用于任务启动或产物生成之后。在仓库根目录执行本地部分。

1. 实时日志

   ```sh
   ssh -o IPQoS=none lab-server 'tail -F ~/dermatome_mobilesam_v01/runs/v01/train.log'
   ```

2. 拉回三项评估产物

   ```sh
   (umask 077; dest=experiments/mobilesam_lora/outputs; mkdir -p "$dest" && rsync -avz -e 'ssh -o IPQoS=none' --chmod=go-rwx --include='/best_merged_mobile_sam.pt' --include='/eval_summary.json' --include='/compare_vis/***' --exclude='*' lab-server:dermatome_mobilesam_v01/outputs/ "$dest/")
   ```

3. 确认评估结果并将权重独立归档后，关闭 ISAT 并切换标注链接。重开 ISAT 后，模型菜单仍显示 `mobile_sam.pt`。

   ```sh
   tools/annotation_workspace/.venv/bin/python -B tools/annotation_workspace/scripts/select_mobilesam.py v0.1_52imgs_20261202
   ```
