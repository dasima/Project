from pathlib import Path
from math import cos, sin, pi
import random

import numpy as np
from PIL import Image, ImageDraw, ImageFilter


output = Path(__file__).parent / 'public' / 'media'
rng = random.Random(77)
noise = np.random.default_rng(77)


def gradient(width, height, start, end):
    colors = np.linspace(start, end, height)[:, None, :]
    grain = noise.normal(0, 1.8, (height, width, 1))
    return Image.fromarray(np.uint8(np.clip(colors + grain, 0, 255)))


def hero():
    width, height = 1240, 510
    y, x = np.mgrid[0:height, 0:width]
    glow = np.exp(-(((x-809)/350)**2 + ((y-264)/235)**2))
    edges = np.exp(-(((x-1070)/230)**2 + ((y-375)/170)**2))
    image = Image.fromarray(np.uint8(np.clip(np.array([22, 15, 36]) + glow[..., None] * [58, 30, 104] + edges[..., None] * [22, 15, 57] + noise.normal(0, 1.25, (height, width, 1)), 0, 255)))
    draw = ImageDraw.Draw(image, 'RGBA')
    for i in range(412, width, 29):
        draw.line((i, 0, i, height), fill=(160, 130, 232, 19))
    for i in range(2, height, 29):
        draw.line((400, i, width, i), fill=(160, 130, 232, 19))
    for i in range(4):
        draw.ellipse((611-i*28, 35-i*9, 1130+i*26, 482+i*12), outline=(160, 121, 222, 38-i*7), width=1)
    for i in range(92):
        px, py = rng.randrange(435, 1235), rng.randrange(10, 493)
        radius = rng.choice([1, 1, 1, 2, 3])
        draw.ellipse((px-radius, py-radius, px+radius, py+radius), fill=(206, 176, 255, rng.randrange(24, 160)))

    def curve(t, across):
        orbit = 162 + 47*cos(2*t - .44)
        return np.array([orbit * cos(t) + 15*cos(3*t), .78*orbit*sin(t), 100*sin(2*t + .58)]) + across*np.array([cos(2*t+.4)*cos(t), cos(2*t+.4)*sin(t), sin(2*t+.4)])

    def project(p):
        px, py, pz = p
        scale = 600 / (600 - pz)
        tilted_x = px*.866 + py*.5
        tilted_y = -px*.5 + py*.866
        return 867 + tilted_x*scale*1.72, 254 + tilted_y*scale*1.38

    art = Image.new('RGBA', image.size)
    ribbon = ImageDraw.Draw(art)
    faces = []
    cuts = 300
    for i in range(cuts):
        t, next_t = i*2*pi/cuts, (i+1)*2*pi/cuts
        face = [curve(t, -28), curve(t, 28), curve(next_t, 28), curve(next_t, -28)]
        depth = np.mean([point[2] for point in face])
        normal = np.cross(face[1]-face[0], face[3]-face[0])
        normal /= max(np.linalg.norm(normal), .01)
        light = abs(np.dot(normal, np.array([-.33, -.44, .83])))
        faces.append((depth, t, next_t, light, face, i))
    for depth, t, next_t, light, face, i in sorted(faces):
        shimmer = max(0, cos(3*t+.7))**4
        intensity = .41 + .58*light + .38*shimmer
        color = tuple(int(min(255, value*intensity)) for value in (166, 104, 254))
        ribbon.polygon([project(point) for point in face], fill=(*color, 255))
        for side in [-28, 28]:
            ribbon.line([project(curve(t, side)), project(curve(next_t, side))], fill=(221, 174, 255, 234), width=2)
        if i % 17 < 13:
            ribbon.polygon([project(curve(t, -16)), project(curve(t, 16)), project(curve(next_t, 16)), project(curve(next_t, -16))], fill=tuple(int(c*.49) for c in color)+(255,))
        if i % 8 < 4:
            for side in [-1, 1]:
                ribbon.polygon([project(curve(t, side*20)), project(curve(t, side*24)), project(curve(next_t, side*24)), project(curve(next_t, side*20))], fill=(35, 23, 67, 255))
    bloom = art.filter(ImageFilter.GaussianBlur(21))
    image = Image.alpha_composite(image.convert('RGBA'), bloom)
    image.alpha_composite(art)
    draw = ImageDraw.Draw(image, 'RGBA')
    for px, py, size in [(656, 140, 9), (1087, 87, 11), (1105, 356, 7), (708, 392, 5), (930, 71, 5)]:
        draw.line((px-size, py, px+size, py), fill=(222, 191, 255, 193), width=1)
        draw.line((px, py-size, px, py+size), fill=(222, 191, 255, 193), width=1)
    image.convert('RGB').save(output/'hero.webp', quality=91)


def coast(width, height):
    image = gradient(width, height, [130, 191, 204], [29, 101, 112])
    draw = ImageDraw.Draw(image, 'RGBA')
    draw.polygon([(0, 102), (width, 87), (width, height), (0, height)], fill=(18, 106, 122, 255))
    for i in range(2400):
        x, y = rng.randrange(width), rng.randrange(96, height)
        shade = rng.randrange(5, 72)
        draw.line((x, y, x + rng.randrange(2, 30), y - 1), fill=(169, 237, 223, shade))
    for j, shade in enumerate([(214, 221, 186, 170), (106, 182, 152, 255), (40, 111, 92, 255), (36, 58, 47, 255)]):
        edge = [(x, 180+j*13 - x*.24 + 28*sin(x/54+j*.15) + 11*sin(x/19)) for x in range(0, width + 1, 2)]
        draw.polygon(edge + [(width, height), (0, height)], fill=shade)
    for i in range(4500):
        x = rng.randrange(width)
        shoreline = 215 - x*.24 + 28*sin(x/54+.45) + 11*sin(x/19)
        y = rng.randrange(height)
        if y > shoreline:
            draw.line((x, y, x+rng.randrange(1, 7), y-rng.randrange(1, 4)), fill=(rng.randrange(38, 141), rng.randrange(80, 146), 70, 153))
    return image


def city(width, height):
    image = gradient(width, height, [28, 28, 75], [93, 48, 98])
    lights = Image.new('RGBA', image.size)
    draw = ImageDraw.Draw(image, 'RGBA')
    draw_light = ImageDraw.Draw(lights)
    vanishing = width*.55
    horizon = height*.63
    draw.polygon([(0,height), (vanishing-16,horizon), (vanishing+13,horizon), (width,height)], fill=(25, 25, 51, 255))
    for side in [-1, 1]:
        for i in range(34, 0, -1):
            distance = (i/34)**1.53
            x = vanishing+side*(11+distance*350)
            base = horizon+distance*78
            wing = 9+distance*rng.uniform(18, 58)
            top = max(-5, base-rng.uniform(75, 220)*distance-20)
            points = [(x, top), (x+side*wing, top-17*distance), (x+side*wing, base+5), (x, base)]
            draw.polygon(points, fill=(23, 19+rng.randrange(16), 50+rng.randrange(28), 255))
            for j in range(9):
                yy = top+(base-top)*j/10
                for k in range(3):
                    if rng.random() < .51:
                        xx = x+side*wing*(.15+k*.26)
                        shade = rng.choice([(233, 90, 183, 240), (142, 128, 251, 239), (89, 217, 241, 235), (255, 170, 114, 220)])
                        bounds = (min(xx, xx+1+distance*3), yy, max(xx, xx+1+distance*3), yy+1+distance*3)
                        draw.rectangle(bounds, fill=shade)
                        draw_light.rectangle(bounds, fill=shade)
            if i%5 == 0:
                color = (234, 81, 180, 250) if side == 1 else (80, 168, 253, 250)
                draw.line((x, top, x, base), fill=color, width=2)
                draw_light.line((x, top, x, base), fill=color, width=5)
    for i in range(80):
        y = rng.uniform(horizon+6, height)
        x = vanishing+rng.uniform(-2.9, 2.5)*(y-horizon)
        color = rng.choice([(216, 91, 169, 100), (59, 151, 232, 140), (175, 135, 222, 119)])
        draw_light.line((x, y, x+rng.randrange(3, 31), y), fill=color, width=rng.randrange(1, 3))
    composite = Image.alpha_composite(image.convert('RGBA'), lights.filter(ImageFilter.GaussianBlur(6)))
    composite.alpha_composite(lights)
    return composite.convert('RGB')


def desert(width, height):
    image = gradient(width, height, [137, 87, 89], [252, 181, 115])
    draw = ImageDraw.Draw(image, 'RGBA')
    draw.ellipse((397, 44, 464, 111), fill=(255, 206, 151, 250))
    palettes = [(140, 81, 80), (183, 100, 73), (196, 117, 76), (155, 71, 58), (108, 48, 54)]
    for index, color in enumerate(palettes):
        edge = [(x, 104+index*36+28*sin(x/(100-index*9)+index*1.7)+14*cos(x/(48+index*5)+index*1.8)) for x in range(width+1)]
        draw.polygon(edge+[(width, height), (0, height)], fill=(*color, 255))
        for offset in range(2, 34, 3):
            draw.line([(x, y+offset+5*sin(x/57)) for x,y in edge[::3]], fill=(252, 166, 119, 15+offset//3), width=1)
    draw.ellipse((317, 184, 322, 189), fill=(49, 28, 38, 255))
    draw.line((320, 188, 318, 204, 324, 211), fill=(57, 29, 38, 244), width=4)
    draw.line((319, 201, 314, 213), fill=(57, 29, 38, 244), width=2)
    return image


def portrait(width, height):
    image = gradient(width, height, [107, 66, 99], [55, 42, 80])
    draw = ImageDraw.Draw(image, 'RGBA')
    for i in range(45, 0, -1):
        draw.ellipse((270-i*4, 123-i*4, 350+i*4, 208+i*4), fill=(209, 144, 148, 5))
    for x in [47, 96, 505, 551]:
        draw.rectangle((x, 0, x+9, height), fill=(219, 145, 201, 25))
    draw.rounded_rectangle((35, 106, 154, 249), radius=21, outline=(186, 139, 188, 54), width=2)
    draw.ellipse((215, 38, 428, 305), fill=(44, 25, 48, 255))
    draw.ellipse((130, 230, 519, 472), fill=(37, 40, 69, 255))
    draw.polygon([(209, 254), (274, 217), (366, 218), (431, 254), (371, 348), (259, 347)], fill=(74, 70, 109, 255))
    draw.rounded_rectangle((281, 174, 355, 289), radius=32, fill=(171, 95, 99, 255))
    draw.ellipse((239, 65, 388, 244), fill=(223, 147, 135, 255))
    draw.pieslice((249, 70, 391, 249), 278, 102, fill=(174, 103, 115, 125))
    draw.pieslice((224, 40, 401, 198), 180, 354, fill=(53, 28, 54, 255))
    draw.polygon([(241, 84), (255, 65), (332, 54), (361, 95), (252, 128), (240, 181)], fill=(52, 29, 54, 255))
    draw.polygon([(365, 77), (391, 95), (402, 204), (367, 242), (384, 164)], fill=(56, 33, 57, 255))
    for xx in [280, 344]:
        draw.arc((xx-13, 130, xx+13, 144), 189, 348, fill=(87, 43, 56, 255), width=3)
        draw.ellipse((xx-11, 145, xx+11, 154), fill=(232, 189, 172, 255))
        draw.ellipse((xx-3, 144, xx+5, 155), fill=(70, 45, 60, 255))
    draw.line([(320, 143), (311, 176), (323, 179)], fill=(141, 76, 89, 200), width=2)
    draw.arc((297, 187, 339, 208), 7, 173, fill=(112, 50, 77, 245), width=4)
    draw.ellipse((370, 176, 379, 189), outline=(251, 201, 148, 230), width=2)
    draw.rectangle((476, 221, 523, 289), fill=(135, 99, 161, 220))
    draw.rectangle((478, 225, 519, 249), fill=(220, 170, 194, 160))
    return image


hero()
for name, draw_scene in [('coast', coast), ('city', city), ('desert', desert), ('portrait', portrait)]:
    scene = draw_scene(620, 310).convert('RGB')
    scene.save(output / f'{name}.webp', quality=90)
